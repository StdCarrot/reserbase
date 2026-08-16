import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import * as compatibilityRunner from "../scripts/run-stage-2-1-compatibility.mjs";

const { runStage21Compatibility } = compatibilityRunner;

type ProcessRequest = Readonly<{
  abortSignal?: AbortSignal;
  arguments: readonly string[];
  command: string;
  environment: Readonly<Record<string, string | undefined>>;
  timeoutMilliseconds?: number;
}>;

type ProcessResult = Readonly<{
  exitCode: number;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
  timedOut?: boolean;
}>;

type ExecuteProcess = (request: ProcessRequest & Readonly<{
  cwd: string;
  onStderr?: (value: string) => void;
  onStdout?: (value: string) => void;
}>) => Promise<ProcessResult>;

type SignalListener = (signal: "SIGINT" | "SIGTERM") => void;

const repositoryRoot = resolve(import.meta.dirname, "..");
const composeFile = resolve(repositoryRoot, "compose.compatibility.yaml");

function result(overrides: Partial<ProcessResult> = {}): ProcessResult {
  return {
    exitCode: 0,
    signal: null,
    stderr: "",
    stdout: "",
    ...overrides,
  };
}

function composeProject(request: ProcessRequest) {
  const projectIndex = request.arguments.indexOf("--project-name");

  return projectIndex === -1 ? undefined : request.arguments[projectIndex + 1];
}

function isComposeCommand(request: ProcessRequest, command: string) {
  return request.command === "docker"
    && request.arguments.includes("compose")
    && request.arguments.includes(command);
}

function processIsAlive(processId: number) {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return !(
      typeof error === "object"
      && error !== null
      && "code" in error
      && error.code === "ESRCH"
    );
  }
}

function createHarness(options: {
  childResult?: ProcessResult;
  largeDiagnostics?: boolean;
  ownershipMismatch?: "container" | "network" | "volume";
  signalChild?: "SIGINT" | "SIGTERM";
  signalTeardown?: "SIGINT" | "SIGTERM";
} = {}) {
  const calls: ProcessRequest[] = [];
  const output: string[] = [];
  const errors: string[] = [];
  const signalListeners = new Set<SignalListener>();
  let activeProject: string | undefined;
  let childCompleted = false;
  let invocation = 0;
  let started = false;
  let teardownSignalSent = false;

  const execute = async (request: ProcessRequest): Promise<ProcessResult> => {
    calls.push(request);

    if (isComposeCommand(request, "up")) {
      activeProject = composeProject(request);
      started = true;
      return result({ stdout: "compatibility databases healthy\n" });
    }

    if (request.command === "pnpm") {
      if (options.signalChild !== undefined) {
        for (const listener of signalListeners) {
          listener(options.signalChild);
        }
        expect(request.abortSignal?.aborted).toBe(true);
        expect(request.abortSignal?.reason).toBe(options.signalChild);
        return result({
          exitCode: options.signalChild === "SIGINT" ? 130 : 143,
          signal: options.signalChild,
          stderr: `child received ${options.signalChild}\n`,
        });
      }

      childCompleted = true;
      return options.childResult ?? result({ stdout: "child passed\n" });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "ps"
      && request.arguments.includes("--all")
    ) {
      if (
        started
        && childCompleted
        && !teardownSignalSent
        && options.signalTeardown !== undefined
      ) {
        teardownSignalSent = true;
        for (const listener of signalListeners) {
          listener(options.signalTeardown);
        }
      }
      return result({
        stdout: started ? "container-postgres\ncontainer-mysql\n" : "",
      });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "network"
      && request.arguments[1] === "ls"
    ) {
      return result({ stdout: started ? "network-default\n" : "" });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "volume"
      && request.arguments[1] === "ls"
    ) {
      return result({
        stdout: started ? "volume-postgres\nvolume-mysql\n" : "",
      });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "inspect"
    ) {
      const project = options.ownershipMismatch === "container"
        ? "another-project"
        : activeProject;
      return result({
        stdout: [
          JSON.stringify({
            "com.docker.compose.project": project,
            "com.docker.compose.service": "postgres",
          }),
          JSON.stringify({
            "com.docker.compose.project": activeProject,
            "com.docker.compose.service": "mysql",
          }),
        ].join("\n") + "\n",
      });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "network"
      && request.arguments[1] === "inspect"
    ) {
      return result({
        stdout: JSON.stringify({
          "com.docker.compose.network": "default",
          "com.docker.compose.project": options.ownershipMismatch === "network"
            ? "another-project"
            : activeProject,
        }) + "\n",
      });
    }

    if (
      request.command === "docker"
      && request.arguments[0] === "volume"
      && request.arguments[1] === "inspect"
    ) {
      return result({
        stdout: [
          JSON.stringify({
            "com.docker.compose.project": activeProject,
            "com.docker.compose.volume": "compatibility-postgres",
          }),
          JSON.stringify({
            "com.docker.compose.project": options.ownershipMismatch === "volume"
              ? "another-project"
              : activeProject,
            "com.docker.compose.volume": "compatibility-mysql",
          }),
        ].join("\n") + "\n",
      });
    }

    if (isComposeCommand(request, "ps")) {
      return result({
        stdout: options.largeDiagnostics
          ? `${"P".repeat(200_000)}PS_END`
          : "compose ps diagnostics\n",
      });
    }

    if (isComposeCommand(request, "logs")) {
      return result({
        stderr: options.largeDiagnostics
          ? `${"L".repeat(200_000)}LOG_END`
          : "compose log diagnostics\n",
      });
    }

    if (isComposeCommand(request, "down")) {
      started = false;
      return result({ stdout: "compatibility resources removed\n" });
    }

    throw new Error(
      `Unexpected process request: ${request.command} ${request.arguments.join(" ")}`,
    );
  };

  return {
    calls,
    dependencies: {
      execute,
      randomBytes: (size: number) => {
        invocation += 1;
        return Buffer.alloc(size, invocation);
      },
      reserveLoopbackPorts: async (host: string) => {
        expect(host).toBe("127.0.0.1");
        return { mysqlPort: 13_306, postgresPort: 15_432 };
      },
      signals: {
        subscribe(listener: SignalListener) {
          signalListeners.add(listener);
          return () => signalListeners.delete(listener);
        },
      },
      writeStderr: (value: string) => errors.push(value),
      writeStdout: (value: string) => output.push(value),
    },
    errors,
    output,
  };
}

describe("Stage 2.1 compatibility runner", () => {
  test("exposes its process executor for liveness verification", () => {
    expect(
      (compatibilityRunner as Record<string, unknown>).executeProcess,
    ).toBeTypeOf("function");
  });

  test("bounds termination of a signal-ignoring process tree", async () => {
    const executeProcess = (
      compatibilityRunner as unknown as { executeProcess: ExecuteProcess }
    ).executeProcess;
    const descendantSource = [
      "process.on('SIGINT', () => {});",
      "process.on('SIGTERM', () => {});",
      "setTimeout(() => process.exit(0), 4000);",
    ].join("");
    const parentSource = [
      "import { spawn } from 'node:child_process';",
      "process.on('SIGINT', () => {});",
      "process.on('SIGTERM', () => {});",
      `const child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(descendantSource)}], { stdio: 'ignore' });`,
      "process.stdout.write(`DESCENDANT=${child.pid}\\n`);",
      "setTimeout(() => process.exit(0), 2500);",
    ].join("");
    const controller = new AbortController();
    let descendantProcessId: number | undefined;
    const startedAt = Date.now();

    try {
      const execution = await executeProcess({
        abortSignal: controller.signal,
        arguments: ["--input-type=module", "-e", parentSource],
        command: process.execPath,
        cwd: repositoryRoot,
        environment: process.env,
        onStdout(value) {
          const match = value.match(/DESCENDANT=(\d+)/);
          if (match !== null) {
            descendantProcessId = Number(match[1]);
            controller.abort("SIGTERM");
          }
        },
      });

      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(execution.exitCode).not.toBe(0);
      expect(descendantProcessId).toBeTypeOf("number");
      expect(processIsAlive(descendantProcessId!)).toBe(false);
    } finally {
      if (
        descendantProcessId !== undefined
        && processIsAlive(descendantProcessId)
      ) {
        process.kill(descendantProcessId, "SIGKILL");
      }
    }
  }, 6_000);

  test.skipIf(process.platform === "win32")(
    "waits for group escalation when the parent exits before an ignoring descendant",
    async () => {
      const executeProcess = (
        compatibilityRunner as unknown as { executeProcess: ExecuteProcess }
      ).executeProcess;
      const descendantSource = [
        "process.on('SIGTERM', () => {});",
        "process.stdout.write(`DESCENDANT_READY=${process.pid}\\n`);",
        "setTimeout(() => process.exit(0), 4000);",
      ].join("");
      const parentSource = [
        "import { spawn } from 'node:child_process';",
        "process.on('SIGTERM', () => process.exit(0));",
        `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(descendantSource)}], { stdio: 'inherit' });`,
        "setTimeout(() => process.exit(0), 2500);",
      ].join("");
      const controller = new AbortController();
      let descendantProcessId: number | undefined;
      const startedAt = Date.now();

      try {
        await executeProcess({
          abortSignal: controller.signal,
          arguments: ["--input-type=module", "-e", parentSource],
          command: process.execPath,
          cwd: repositoryRoot,
          environment: process.env,
          onStdout(value) {
            const match = value.match(/DESCENDANT_READY=(\d+)/);
            if (match !== null) {
              descendantProcessId = Number(match[1]);
              controller.abort("SIGTERM");
            }
          },
        });

        const elapsedMilliseconds = Date.now() - startedAt;
        expect(elapsedMilliseconds).toBeGreaterThanOrEqual(450);
        expect(elapsedMilliseconds).toBeLessThan(1_500);
        expect(descendantProcessId).toBeTypeOf("number");
        expect(processIsAlive(descendantProcessId!)).toBe(false);
      } finally {
        if (
          descendantProcessId !== undefined
          && processIsAlive(descendantProcessId)
        ) {
          process.kill(descendantProcessId, "SIGKILL");
        }
      }
    },
    6_000,
  );

  test("streams complete output while retaining a bounded tail before timeout", async () => {
    const executeProcess = (
      compatibilityRunner as unknown as { executeProcess: ExecuteProcess }
    ).executeProcess;
    const source = [
      "process.on('SIGTERM', () => {});",
      "process.stdout.write('A'.repeat(100000) + 'STDOUT_END');",
      "process.stderr.write('B'.repeat(100000) + 'STDERR_END');",
      "setTimeout(() => process.exit(0), 2500);",
    ].join("");
    let liveStderr = "";
    let liveStdout = "";
    const startedAt = Date.now();

    const execution = await executeProcess({
      arguments: ["--input-type=module", "-e", source],
      command: process.execPath,
      cwd: repositoryRoot,
      environment: process.env,
      onStderr: (value) => {
        liveStderr += value;
      },
      onStdout: (value) => {
        liveStdout += value;
      },
      timeoutMilliseconds: 1_000,
    });

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(execution.timedOut).toBe(true);
    expect(liveStdout).toHaveLength(100_010);
    expect(liveStderr).toHaveLength(100_010);
    expect(execution.stdout.length).toBeLessThan(70_000);
    expect(execution.stderr.length).toBeLessThan(70_000);
    expect(execution.stdout).toMatch(/diagnostic output truncated/);
    expect(execution.stderr).toMatch(/diagnostic output truncated/);
    expect(execution.stdout).toMatch(/STDOUT_END$/);
    expect(execution.stderr).toMatch(/STDERR_END$/);
  }, 6_000);

  test("is registered as the Stage 2.1 compatibility command", async () => {
    const manifest = JSON.parse(
      await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };

    expect(manifest.scripts?.["compatibility:stage-2-1"]).toBe(
      "node scripts/run-stage-2-1-compatibility.mjs",
    );
  });

  test("uses an invocation-owned Compose project and isolated loopback ports", async () => {
    const harness = createHarness();
    const arguments_ = [
      "--task",
      "M2.1-T01",
      "--",
      "pnpm",
      "--filter",
      "@reserbase/typeorm",
      "test:integration",
    ];

    await runStage21Compatibility({
      arguments: arguments_,
      dependencies: harness.dependencies,
      environment: { KEEP_ME: "kept", COMPOSE_PROJECT_NAME: "shared-project" },
      repositoryRoot,
    });
    await runStage21Compatibility({
      arguments: arguments_,
      dependencies: harness.dependencies,
      environment: { KEEP_ME: "kept", COMPOSE_PROJECT_NAME: "shared-project" },
      repositoryRoot,
    });

    const upCalls = harness.calls.filter((call) => isComposeCommand(call, "up"));
    expect(upCalls).toHaveLength(2);
    const projects = upCalls.map(composeProject);
    expect(new Set(projects).size).toBe(2);
    expect(projects[0]).toMatch(/^reserbase-m2-1-t01-[a-f0-9]{24}$/);
    for (const call of upCalls) {
      expect(call.arguments).toEqual([
        "compose",
        "--file",
        composeFile,
        "--project-name",
        composeProject(call),
        "up",
        "--detach",
        "--wait",
        "--wait-timeout",
        "120",
        "postgres",
        "mysql",
      ]);
      expect(call.environment).toMatchObject({
        COMPOSE_PROJECT_NAME: composeProject(call),
        RESERBASE_MYSQL_PORT: "13306",
        RESERBASE_POSTGRES_PORT: "15432",
      });
    }

    const childCalls = harness.calls.filter((call) => call.command === "pnpm");
    expect(childCalls).toHaveLength(2);
    for (const call of childCalls) {
      expect(call.arguments).toEqual([
        "--filter",
        "@reserbase/typeorm",
        "test:integration",
      ]);
      expect(call.environment).toMatchObject({
        KEEP_ME: "kept",
        RESERBASE_MYSQL_HOST: "127.0.0.1",
        RESERBASE_MYSQL_PORT: "13306",
        RESERBASE_POSTGRES_HOST: "127.0.0.1",
        RESERBASE_POSTGRES_PORT: "15432",
      });
      expect(call.environment.COMPOSE_PROJECT_NAME).toBeUndefined();
    }

    const downCalls = harness.calls.filter((call) => isComposeCommand(call, "down"));
    expect(downCalls).toHaveLength(2);
    for (const call of downCalls) {
      expect(call.arguments).toContain("--volumes");
      const index = harness.calls.indexOf(call);
      expect(harness.calls.slice(0, index).some((candidate) => (
        candidate.command === "docker"
        && candidate.arguments[0] === "volume"
        && candidate.arguments[1] === "inspect"
        && composeProject(call) !== undefined
      ))).toBe(true);
    }
  });

  test("captures child and Compose diagnostics before a verified finally teardown", async () => {
    const harness = createHarness({
      childResult: result({
        exitCode: 7,
        stderr: "child stderr\n",
        stdout: "child stdout\n",
      }),
    });

    await expect(runStage21Compatibility({
      arguments: ["--task", "M2.1-T01", "--", "pnpm", "test"],
      dependencies: harness.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/child stdout[\s\S]*child stderr[\s\S]*compose ps diagnostics[\s\S]*compose log diagnostics/);

    const diagnosticsIndex = harness.calls.findIndex((call) => (
      isComposeCommand(call, "logs")
    ));
    const downIndex = harness.calls.findIndex((call) => isComposeCommand(call, "down"));
    expect(diagnosticsIndex).toBeGreaterThan(-1);
    expect(downIndex).toBeGreaterThan(diagnosticsIndex);
  });

  test("bounds retained failure diagnostics and gives Compose collection a deadline", async () => {
    const harness = createHarness({
      childResult: result({
        exitCode: 7,
        stderr: `${"E".repeat(200_000)}CHILD_STDERR_END`,
        stdout: `${"O".repeat(200_000)}CHILD_STDOUT_END`,
      }),
      largeDiagnostics: true,
    });

    const error = await runStage21Compatibility({
      arguments: ["--task", "M2.1-T01", "--", "pnpm", "test"],
      dependencies: harness.dependencies,
      environment: {},
      repositoryRoot,
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.length).toBeLessThan(300_000);
    expect(message).toMatch(/diagnostic output truncated/);
    expect(message).toContain("CHILD_STDOUT_END");
    expect(message).toContain("CHILD_STDERR_END");
    expect(message).toContain("PS_END");
    expect(message).toContain("LOG_END");
    const diagnosticCalls = harness.calls.filter((call) => (
      isComposeCommand(call, "ps") || isComposeCommand(call, "logs")
    ));
    expect(diagnosticCalls).toHaveLength(2);
    expect(diagnosticCalls.every((call) => (
      typeof call.timeoutMilliseconds === "number"
      && call.timeoutMilliseconds > 0
      && call.timeoutMilliseconds <= 10_000
    ))).toBe(true);
    const logsCall = diagnosticCalls.find((call) => (
      isComposeCommand(call, "logs")
    ));
    expect(logsCall?.arguments).toContain("--tail");
    expect(logsCall?.arguments).toContain("200");
  });

  test("retains resources and gives recovery details after an ownership mismatch", async () => {
    const harness = createHarness({ ownershipMismatch: "volume" });

    await expect(runStage21Compatibility({
      arguments: ["--task", "M2.1-T01", "--", "pnpm", "test"],
      dependencies: harness.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/ownership mismatch[\s\S]*retained[\s\S]*docker compose[\s\S]*--project-name/);

    expect(harness.calls.some((call) => isComposeCommand(call, "down"))).toBe(false);
  });

  test.each(["SIGINT", "SIGTERM"] as const)(
    "forwards %s to the child and tears down only after label verification",
    async (signal) => {
      const harness = createHarness({ signalChild: signal });

      await expect(runStage21Compatibility({
        arguments: ["--task", "M2.1-T01", "--", "pnpm", "test"],
        dependencies: harness.dependencies,
        environment: {},
        repositoryRoot,
      })).rejects.toThrow(new RegExp(signal));

      const inspectIndex = harness.calls.findIndex((call) => (
        call.command === "docker"
        && call.arguments[0] === "volume"
        && call.arguments[1] === "inspect"
      ));
      const downIndex = harness.calls.findIndex((call) => isComposeCommand(call, "down"));
      expect(inspectIndex).toBeGreaterThan(-1);
      expect(downIndex).toBeGreaterThan(inspectIndex);
    },
  );

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "reports %s received during teardown after completing label-verified cleanup",
    async (signal, exitCode) => {
      const harness = createHarness({ signalTeardown: signal });

      const error = await runStage21Compatibility({
        arguments: ["--task", "M2.1-T01", "--", "pnpm", "test"],
        dependencies: harness.dependencies,
        environment: {},
        repositoryRoot,
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toMatchObject({ exitCode });
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(signal);
      const inspectIndex = harness.calls.findIndex((call) => (
        call.command === "docker"
        && call.arguments[0] === "volume"
        && call.arguments[1] === "inspect"
      ));
      const downIndex = harness.calls.findIndex((call) => (
        isComposeCommand(call, "down")
      ));
      expect(inspectIndex).toBeGreaterThan(-1);
      expect(downIndex).toBeGreaterThan(inspectIndex);
    },
  );

  test("rejects runner-level Compose project overrides before Docker runs", async () => {
    const harness = createHarness();

    await expect(runStage21Compatibility({
      arguments: [
        "--task",
        "M2.1-T01",
        "--project-name",
        "shared-project",
        "--",
        "pnpm",
        "test",
      ],
      dependencies: harness.dependencies,
      environment: {},
      repositoryRoot,
    })).rejects.toThrow(/does not accept a Compose project name/);

    expect(harness.calls).toEqual([]);
  });
});
