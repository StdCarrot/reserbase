#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const loopbackHost = "127.0.0.1";
const readinessTimeoutSeconds = 120;
const diagnosticCollectionDeadlineMilliseconds = 10_000;
const diagnosticTailCharacterLimit = 64 * 1024;
const terminationGraceMilliseconds = 500;
const treeTerminationPollMilliseconds = 10;
const treeTerminationWaitMilliseconds = 500;
const windowsTreeTerminationTimeoutMilliseconds = 2_000;
const allowedServices = new Set(["mysql", "postgres"]);
const allowedNetworks = new Set(["default"]);
const allowedVolumes = new Set([
  "compatibility-mysql",
  "compatibility-postgres",
]);

class CompatibilityRunnerError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = "CompatibilityRunnerError";
    this.exitCode = exitCode;
  }
}

function normalizedEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter(([, value]) => value !== undefined),
  );
}

function createDiagnosticTail(limit = diagnosticTailCharacterLimit) {
  let omittedCharacters = 0;
  let tail = "";

  return {
    append(value) {
      if (value.length >= limit) {
        omittedCharacters += tail.length + value.length - limit;
        tail = value.slice(-limit);
        return;
      }
      tail += value;
      if (tail.length > limit) {
        const overflow = tail.length - limit;
        omittedCharacters += overflow;
        tail = tail.slice(overflow);
      }
    },
    value() {
      return omittedCharacters === 0
        ? tail
        : `[diagnostic output truncated: ${omittedCharacters} characters omitted]\n${tail}`;
    },
  };
}

function boundedDiagnosticTail(value) {
  const tail = createDiagnosticTail();
  tail.append(value);
  return tail.value();
}

function runWindowsTreeTermination(processId, force) {
  return new Promise((resolvePromise) => {
    const taskkill = spawn(
      "taskkill",
      ["/pid", String(processId), "/t", ...(force ? ["/f"] : [])],
      {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    let settled = false;
    let forcedSettlementTimer;
    let timeoutTimer;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(forcedSettlementTimer);
      clearTimeout(timeoutTimer);
      resolvePromise();
    };
    timeoutTimer = setTimeout(() => {
      taskkill.kill();
      forcedSettlementTimer = setTimeout(
        finish,
        treeTerminationPollMilliseconds,
      );
    }, windowsTreeTerminationTimeoutMilliseconds);

    taskkill.once("error", finish);
    taskkill.once("close", finish);
  });
}

function signalProcessTree(processId, signal, force = false) {
  if (process.platform === "win32") {
    return runWindowsTreeTermination(processId, force);
  }

  try {
    process.kill(-processId, force ? "SIGKILL" : signal);
  } catch (error) {
    if (
      typeof error !== "object"
      || error === null
      || !("code" in error)
      || error.code !== "ESRCH"
    ) {
      throw error;
    }
  }

  return Promise.resolve();
}

function processGroupExists(processGroupId) {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    ) {
      return false;
    }
    return true;
  }
}

async function waitForProcessGroupExit(processGroupId) {
  const deadline = Date.now() + treeTerminationWaitMilliseconds;
  while (processGroupExists(processGroupId) && Date.now() < deadline) {
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, treeTerminationPollMilliseconds);
    });
  }
}

export function executeProcess(request) {
  return new Promise((resolvePromise) => {
    const child = spawn(request.command, request.arguments, {
      cwd: request.cwd,
      detached: process.platform !== "win32",
      env: normalizedEnvironment(request.environment),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const processTreeId = child.pid;
    let settled = false;
    let timedOut = false;
    let terminationRequested = false;
    let treeTerminationComplete = false;
    let terminationTimer;
    let timeoutTimer;
    let pendingResult;
    const stderr = createDiagnosticTail();
    const stdout = createDiagnosticTail();

    const finish = (executionResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(terminationTimer);
      clearTimeout(timeoutTimer);
      request.abortSignal?.removeEventListener("abort", abort);
      resolvePromise(executionResult);
    };
    const finishWhenTreeIsTerminated = () => {
      if (
        pendingResult !== undefined
        && (!terminationRequested || treeTerminationComplete)
      ) {
        finish(pendingResult);
      }
    };
    const recordResult = (executionResult) => {
      pendingResult ??= executionResult;
      finishWhenTreeIsTerminated();
    };
    const terminate = (terminationSignal) => {
      if (terminationRequested) {
        return;
      }
      terminationRequested = true;
      if (processTreeId === undefined) {
        treeTerminationComplete = true;
        finishWhenTreeIsTerminated();
        return;
      }

      const gracefulTermination = signalProcessTree(
        processTreeId,
        terminationSignal,
      );
      terminationTimer = setTimeout(async () => {
        try {
          const forcedTermination = signalProcessTree(
            processTreeId,
            terminationSignal,
            true,
          );
          await Promise.allSettled([gracefulTermination, forcedTermination]);
          if (process.platform !== "win32") {
            await waitForProcessGroupExit(processTreeId);
          }
        } finally {
          treeTerminationComplete = true;
          finishWhenTreeIsTerminated();
        }
      }, terminationGraceMilliseconds);
    };
    const abort = () => {
      const signal = request.abortSignal?.reason;
      terminate(signal === "SIGINT" || signal === "SIGTERM" ? signal : "SIGTERM");
    };

    if (request.abortSignal?.aborted) {
      abort();
    } else {
      request.abortSignal?.addEventListener("abort", abort, { once: true });
    }
    if (
      Number.isFinite(request.timeoutMilliseconds)
      && request.timeoutMilliseconds > 0
    ) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate("SIGTERM");
      }, request.timeoutMilliseconds);
    }

    child.stdout?.on("data", (chunk) => {
      const value = chunk.toString();
      stdout.append(value);
      request.onStdout?.(value);
    });
    child.stderr?.on("data", (chunk) => {
      const value = chunk.toString();
      stderr.append(value);
      request.onStderr?.(value);
    });
    child.once("error", (error) => {
      if (settled) {
        return;
      }
      stderr.append(`${error.message}\n`);
      recordResult({
        exitCode: 127,
        signal: null,
        stderr: stderr.value(),
        stdout: stdout.value(),
        timedOut,
      });
    });
    child.once("close", (exitCode, signal) => {
      if (settled) {
        return;
      }
      recordResult({
        exitCode: exitCode ?? (signal === "SIGINT" ? 130 : 143),
        signal,
        stderr: stderr.value(),
        stdout: stdout.value(),
        timedOut,
      });
    });
  });
}

function processSignals() {
  return {
    subscribe(listener) {
      const interrupt = () => listener("SIGINT");
      const terminate = () => listener("SIGTERM");
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      return () => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
      };
    },
  };
}

function listenOnFreePort(server, host) {
  return new Promise((resolvePromise, reject) => {
    const fail = (error) => {
      server.off("listening", ready);
      reject(error);
    };
    const ready = () => {
      server.off("error", fail);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`Cannot reserve a TCP port on ${host}.`));
        return;
      }
      resolvePromise(address.port);
    };
    server.once("error", fail);
    server.once("listening", ready);
    server.listen({ host, port: 0, exclusive: true });
  });
}

function closeServer(server) {
  return new Promise((resolvePromise, reject) => {
    server.close((error) => error === undefined ? resolvePromise() : reject(error));
  });
}

async function reserveLoopbackPorts(host) {
  const postgres = createServer();
  const mysql = createServer();
  try {
    const [postgresPort, mysqlPort] = await Promise.all([
      listenOnFreePort(postgres, host),
      listenOnFreePort(mysql, host),
    ]);
    return { mysqlPort, postgresPort };
  } finally {
    await Promise.allSettled([closeServer(postgres), closeServer(mysql)]);
  }
}

function defaultDependencies() {
  return {
    execute: executeProcess,
    randomBytes,
    reserveLoopbackPorts,
    signals: processSignals(),
    writeStderr: (value) => process.stderr.write(value),
    writeStdout: (value) => process.stdout.write(value),
  };
}

function parseArguments(arguments_) {
  const separatorIndex = arguments_.indexOf("--");
  const runnerArguments = separatorIndex === -1
    ? arguments_
    : arguments_.slice(0, separatorIndex);
  const command = separatorIndex === -1
    ? []
    : arguments_.slice(separatorIndex + 1);

  if (
    runnerArguments.includes("--project-name")
    || runnerArguments.includes("-p")
  ) {
    throw new CompatibilityRunnerError(
      "The compatibility runner does not accept a Compose project name.",
      2,
    );
  }

  if (
    runnerArguments.length !== 2
    || runnerArguments[0] !== "--task"
    || !/^M[0-9]+(?:\.[0-9]+)?-T[0-9]+(?:-C[0-9]+)?$/.test(
      runnerArguments[1] ?? "",
    )
  ) {
    throw new CompatibilityRunnerError(
      "Usage: pnpm compatibility:stage-2-1 --task <task-id> -- <command>",
      2,
    );
  }
  if (command.length === 0) {
    throw new CompatibilityRunnerError(
      "The compatibility runner requires one child command after --.",
      2,
    );
  }

  return {
    command: command[0],
    commandArguments: command.slice(1),
    taskId: runnerArguments[1],
  };
}

function createProjectName(taskId, bytes) {
  const taskSegment = taskId.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-");
  return `reserbase-${taskSegment}-${bytes.toString("hex")}`;
}

function composeArguments(composeFile, projectName, ...arguments_) {
  return [
    "compose",
    "--file",
    composeFile,
    "--project-name",
    projectName,
    ...arguments_,
  ];
}

async function executeChecked(dependencies, request, context) {
  const result = await dependencies.execute(request);
  if (result.exitCode !== 0) {
    throw new CompatibilityRunnerError([
      `${context} failed with exit code ${result.exitCode}.`,
      result.stdout === ""
        ? ""
        : `stdout:\n${boundedDiagnosticTail(result.stdout).trimEnd()}`,
      result.stderr === ""
        ? ""
        : `stderr:\n${boundedDiagnosticTail(result.stderr).trimEnd()}`,
    ].filter(Boolean).join("\n"), result.exitCode);
  }
  return result;
}

function lines(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function parseLabelLines(result, kind) {
  return lines(result.stdout).map((line) => {
    try {
      const labels = JSON.parse(line);
      if (typeof labels !== "object" || labels === null || Array.isArray(labels)) {
        throw new TypeError("labels are not an object");
      }
      return labels;
    } catch (error) {
      throw new CompatibilityRunnerError(
        `Cannot parse ${kind} Docker Compose labels: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
}

async function listProjectResources(dependencies, request) {
  const filter = `label=com.docker.compose.project=${request.projectName}`;
  const base = {
    cwd: request.repositoryRoot,
    environment: request.environment,
  };
  const containers = await executeChecked(dependencies, {
    ...base,
    arguments: ["ps", "--all", "--filter", filter, "--format", "{{.ID}}"],
    command: "docker",
  }, "Docker container ownership lookup");
  const networks = await executeChecked(dependencies, {
    ...base,
    arguments: ["network", "ls", "--filter", filter, "--format", "{{.ID}}"],
    command: "docker",
  }, "Docker network ownership lookup");
  const volumes = await executeChecked(dependencies, {
    ...base,
    arguments: ["volume", "ls", "--filter", filter, "--format", "{{.Name}}"],
    command: "docker",
  }, "Docker volume ownership lookup");

  return {
    containerIds: lines(containers.stdout),
    networkIds: lines(networks.stdout),
    volumeNames: lines(volumes.stdout),
  };
}

function resourceCount(resources) {
  return resources.containerIds.length
    + resources.networkIds.length
    + resources.volumeNames.length;
}

async function inspectLabels(dependencies, request, kind, identifiers) {
  if (identifiers.length === 0) {
    return [];
  }
  const format = kind === "container"
    ? "{{json .Config.Labels}}"
    : "{{json .Labels}}";
  const prefix = kind === "container" ? [] : [kind];
  const result = await executeChecked(dependencies, {
    arguments: [...prefix, "inspect", "--format", format, ...identifiers],
    command: "docker",
    cwd: request.repositoryRoot,
    environment: request.environment,
  }, `Docker ${kind} label inspection`);
  const labels = parseLabelLines(result, kind);
  if (labels.length !== identifiers.length) {
    throw new CompatibilityRunnerError(
      `Docker ${kind} ownership inspection returned ${labels.length} labels for ${identifiers.length} resources.`,
    );
  }
  return labels;
}

function exactAllowedLabels(labels, projectName, labelName, allowedValues) {
  const values = labels.map((entry) => entry[labelName]);
  return labels.every((entry) => (
    entry["com.docker.compose.project"] === projectName
    && typeof entry[labelName] === "string"
    && allowedValues.has(entry[labelName])
  )) && new Set(values).size === values.length;
}

async function verifyProjectOwnership(dependencies, request, options = {}) {
  const resources = await listProjectResources(dependencies, request);
  if (resourceCount(resources) === 0) {
    return { resources, state: "EMPTY" };
  }

  const [containers, networks, volumes] = await Promise.all([
    inspectLabels(
      dependencies,
      request,
      "container",
      resources.containerIds,
    ),
    inspectLabels(dependencies, request, "network", resources.networkIds),
    inspectLabels(dependencies, request, "volume", resources.volumeNames),
  ]);
  const valid = exactAllowedLabels(
    containers,
    request.projectName,
    "com.docker.compose.service",
    allowedServices,
  ) && exactAllowedLabels(
    networks,
    request.projectName,
    "com.docker.compose.network",
    allowedNetworks,
  ) && exactAllowedLabels(
    volumes,
    request.projectName,
    "com.docker.compose.volume",
    allowedVolumes,
  );
  const complete = containers.length === allowedServices.size
    && networks.length === allowedNetworks.size
    && volumes.length === allowedVolumes.size;

  if (!valid || (options.requireComplete === true && !complete)) {
    return { resources, state: "MISMATCH" };
  }
  return { resources, state: "OWNED" };
}

function recoveryDetails(composeFile, projectName) {
  return [
    `Docker Compose ownership mismatch: resources for ${projectName} were retained.`,
    "Inspect the recorded resources and labels before manual recovery.",
    `Recovery command after ownership is confirmed: docker compose --file ${composeFile} --project-name ${projectName} down --volumes`,
  ].join("\n");
}

async function collectDiagnostics(dependencies, request) {
  const results = [];
  const deadline = Date.now() + diagnosticCollectionDeadlineMilliseconds;
  for (const [label, composeCommand] of [
    ["Docker Compose ps", ["ps", "--all"]],
    [
      "Docker Compose logs",
      ["logs", "--no-color", "--timestamps", "--tail", "200"],
    ],
  ]) {
    const remainingMilliseconds = deadline - Date.now();
    if (remainingMilliseconds <= 0) {
      results.push(`${label}: skipped after the diagnostic deadline.`);
      continue;
    }
    try {
      const result = await dependencies.execute({
        arguments: composeArguments(
          request.composeFile,
          request.projectName,
          ...composeCommand,
        ),
        command: "docker",
        cwd: request.repositoryRoot,
        environment: request.environment,
        timeoutMilliseconds: remainingMilliseconds,
      });
      results.push([
        `${label}:`,
        result.timedOut === true ? "collection timed out." : "",
        boundedDiagnosticTail(result.stdout).trimEnd(),
        boundedDiagnosticTail(result.stderr).trimEnd(),
      ].filter(Boolean).join("\n"));
    } catch (error) {
      results.push(
        `${label}: collection failed: ${boundedDiagnosticTail(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  return results.join("\n");
}

export async function runStage21Compatibility(options = {}) {
  const dependencies = options.dependencies ?? defaultDependencies();
  const repositoryRoot = options.repositoryRoot ?? resolve(import.meta.dirname, "..");
  const environment = { ...(options.environment ?? process.env) };
  const parsed = parseArguments(options.arguments ?? process.argv.slice(2));
  const projectName = createProjectName(
    parsed.taskId,
    dependencies.randomBytes(12),
  );
  const composeFile = resolve(repositoryRoot, "compose.compatibility.yaml");
  const ports = await dependencies.reserveLoopbackPorts(loopbackHost);
  const composeEnvironment = {
    ...environment,
    COMPOSE_PROJECT_NAME: projectName,
    RESERBASE_MYSQL_PORT: String(ports.mysqlPort),
    RESERBASE_POSTGRES_PORT: String(ports.postgresPort),
  };
  const childEnvironment = {
    ...environment,
    RESERBASE_MYSQL_HOST: loopbackHost,
    RESERBASE_MYSQL_PORT: String(ports.mysqlPort),
    RESERBASE_POSTGRES_HOST: loopbackHost,
    RESERBASE_POSTGRES_PORT: String(ports.postgresPort),
  };
  delete childEnvironment.COMPOSE_PROJECT_NAME;
  const ownershipRequest = {
    environment: composeEnvironment,
    projectName,
    repositoryRoot,
  };
  let activeController;
  let interruptedBy;
  let primaryError;
  let projectStarted = false;
  let upSucceeded = false;
  const unsubscribe = dependencies.signals.subscribe((signal) => {
    interruptedBy ??= signal;
    activeController?.abort(signal);
  });

  try {
    const baseline = await verifyProjectOwnership(
      dependencies,
      ownershipRequest,
    );
    if (baseline.state !== "EMPTY") {
      throw new CompatibilityRunnerError(recoveryDetails(composeFile, projectName));
    }

    dependencies.writeStdout(
      `[${parsed.taskId}] Starting isolated compatibility project ${projectName} on PostgreSQL ${ports.postgresPort} and MySQL ${ports.mysqlPort}.\n`,
    );
    activeController = new AbortController();
    if (interruptedBy !== undefined) {
      activeController.abort(interruptedBy);
    }
    projectStarted = true;
    const up = await dependencies.execute({
      abortSignal: activeController.signal,
      arguments: composeArguments(
        composeFile,
        projectName,
        "up",
        "--detach",
        "--wait",
        "--wait-timeout",
        String(readinessTimeoutSeconds),
        "postgres",
        "mysql",
      ),
      command: "docker",
      cwd: repositoryRoot,
      environment: composeEnvironment,
      onStderr: dependencies.writeStderr,
      onStdout: dependencies.writeStdout,
    });
    activeController = undefined;
    if (up.exitCode !== 0) {
      const diagnostics = await collectDiagnostics(dependencies, {
        composeFile,
        environment: composeEnvironment,
        projectName,
        repositoryRoot,
      });
      throw new CompatibilityRunnerError([
        `Compatibility database startup failed with exit code ${up.exitCode}.`,
        up.stdout === ""
          ? ""
          : `stdout:\n${boundedDiagnosticTail(up.stdout).trimEnd()}`,
        up.stderr === ""
          ? ""
          : `stderr:\n${boundedDiagnosticTail(up.stderr).trimEnd()}`,
        diagnostics,
      ].filter(Boolean).join("\n"), up.exitCode);
    }
    upSucceeded = true;

    activeController = new AbortController();
    if (interruptedBy !== undefined) {
      activeController.abort(interruptedBy);
    }
    const child = await dependencies.execute({
      abortSignal: activeController.signal,
      arguments: parsed.commandArguments,
      command: parsed.command,
      cwd: repositoryRoot,
      environment: childEnvironment,
      onStderr: dependencies.writeStderr,
      onStdout: dependencies.writeStdout,
    });
    activeController = undefined;
    if (child.exitCode !== 0) {
      const diagnostics = await collectDiagnostics(dependencies, {
        composeFile,
        environment: composeEnvironment,
        projectName,
        repositoryRoot,
      });
      const signalText = child.signal === null
        ? ""
        : `Child command was interrupted by ${child.signal}.`;
      throw new CompatibilityRunnerError([
        `Compatibility child command failed with exit code ${child.exitCode}.`,
        signalText,
        child.stdout === ""
          ? ""
          : `stdout:\n${boundedDiagnosticTail(child.stdout).trimEnd()}`,
        child.stderr === ""
          ? ""
          : `stderr:\n${boundedDiagnosticTail(child.stderr).trimEnd()}`,
        diagnostics,
      ].filter(Boolean).join("\n"), child.exitCode);
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  } finally {
    activeController = undefined;
    if (projectStarted) {
      try {
        const ownership = await verifyProjectOwnership(
          dependencies,
          ownershipRequest,
          { requireComplete: upSucceeded },
        );
        if (ownership.state === "MISMATCH") {
          throw new CompatibilityRunnerError(recoveryDetails(composeFile, projectName));
        }
        if (ownership.state === "OWNED") {
          const down = await dependencies.execute({
            arguments: composeArguments(
              composeFile,
              projectName,
              "down",
              "--volumes",
              "--timeout",
              "15",
            ),
            command: "docker",
            cwd: repositoryRoot,
            environment: composeEnvironment,
            onStderr: dependencies.writeStderr,
            onStdout: dependencies.writeStdout,
          });
          if (down.exitCode !== 0) {
            throw new CompatibilityRunnerError([
              `Label-verified teardown failed for ${projectName}.`,
              boundedDiagnosticTail(down.stdout).trimEnd(),
              boundedDiagnosticTail(down.stderr).trimEnd(),
              recoveryDetails(composeFile, projectName),
            ].filter(Boolean).join("\n"), down.exitCode);
          }
          dependencies.writeStdout(
            `[${parsed.taskId}] Label-verified teardown completed for ${projectName}.\n`,
          );
        }
      } catch (error) {
        const teardownError = error instanceof Error ? error : new Error(String(error));
        primaryError = primaryError === undefined
          ? teardownError
          : new CompatibilityRunnerError(
              `${primaryError.message}\n${teardownError.message}`,
              primaryError.exitCode ?? 1,
            );
      }
    }
    unsubscribe();
  }

  if (interruptedBy !== undefined) {
    const signalExitCode = interruptedBy === "SIGINT" ? 130 : 143;
    const signalAlreadyReported = primaryError instanceof CompatibilityRunnerError
      && primaryError.exitCode === signalExitCode
      && primaryError.message.includes(interruptedBy);
    if (!signalAlreadyReported) {
      const signalMessage = `Compatibility runner intercepted ${interruptedBy} and finished cleanup handling before exiting.`;
      primaryError = new CompatibilityRunnerError(
        primaryError === undefined
          ? signalMessage
          : `${primaryError.message}\n${signalMessage}`,
        signalExitCode,
      );
    }
  }

  if (primaryError !== undefined) {
    throw primaryError;
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  runStage21Compatibility().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof CompatibilityRunnerError
      ? error.exitCode
      : 1;
  });
}
