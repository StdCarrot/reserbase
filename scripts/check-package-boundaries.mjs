import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packagePrefix = "@reserbase/";
const examplePackagePrefix = "@reserbase/example-";
const exampleCompositionPackage = "@reserbase/example-shared";
const runtimeManifestDependencyFields = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
];
const manifestDependencyFields = [
  ...runtimeManifestDependencyFields,
  "devDependencies",
];

export const expectedWorkspacePackages = new Map([
  ["@reserbase/core", "packages/core"],
  ["@reserbase/typeorm", "packages/typeorm"],
  ["@reserbase/server", "packages/server"],
  ["@reserbase/next", "packages/next"],
  ["@reserbase/admin", "packages/admin"],
  ["@reserbase/auth", "packages/auth"],
  ["@reserbase/caldav", "packages/caldav"],
  ["@reserbase/notifications", "packages/notifications"],
  ["@reserbase/payments", "packages/payments"],
  ["@reserbase/sdk", "packages/sdk"],
  ["@reserbase/testing", "packages/testing"],
  ["@reserbase/cli", "packages/cli"],
  ["@reserbase/reference-next", "apps/reference-next"],
]);

const publicReserbasePackageNames = new Set(
  [...expectedWorkspacePackages]
    .filter(([, directory]) => directory.startsWith("packages/"))
    .map(([packageName]) => packageName),
);

export const allowedWorkspaceDependencies = new Map([
  ["@reserbase/core", []],
  ["@reserbase/typeorm", ["@reserbase/core"]],
  [
    "@reserbase/server",
    [
      "@reserbase/core",
      "@reserbase/typeorm",
      "@reserbase/auth",
      "@reserbase/caldav",
      "@reserbase/notifications",
      "@reserbase/payments",
    ],
  ],
  ["@reserbase/next", ["@reserbase/core", "@reserbase/server"]],
  ["@reserbase/admin", ["@reserbase/sdk"]],
  ["@reserbase/auth", ["@reserbase/core"]],
  ["@reserbase/caldav", ["@reserbase/core"]],
  ["@reserbase/notifications", ["@reserbase/core"]],
  ["@reserbase/payments", ["@reserbase/core"]],
  ["@reserbase/sdk", []],
  ["@reserbase/testing", []],
  ["@reserbase/cli", ["@reserbase/server", "@reserbase/typeorm"]],
  [
    "@reserbase/reference-next",
    [
      "@reserbase/core",
      exampleCompositionPackage,
      "@reserbase/admin",
      "@reserbase/auth",
      "@reserbase/caldav",
      "@reserbase/next",
      "@reserbase/server",
      "@reserbase/typeorm",
    ],
  ],
]);

export const allowedWorkspaceDevDependencies = new Map([
  ["@reserbase/core", []],
  ["@reserbase/typeorm", ["@reserbase/testing"]],
  ["@reserbase/server", ["@reserbase/testing", "@reserbase/typeorm"]],
  ["@reserbase/next", []],
  ["@reserbase/admin", []],
  ["@reserbase/auth", ["@reserbase/testing", "@reserbase/typeorm"]],
  ["@reserbase/caldav", []],
  ["@reserbase/notifications", []],
  ["@reserbase/payments", []],
  ["@reserbase/sdk", []],
  ["@reserbase/testing", []],
  ["@reserbase/cli", []],
  ["@reserbase/reference-next", []],
]);

function cycleKey(cycle) {
  const nodes = cycle.slice(0, -1);
  const rotations = nodes.map((_, index) => [
    ...nodes.slice(index),
    ...nodes.slice(0, index),
  ]);

  return rotations.map((rotation) => rotation.join("\u0000")).sort()[0];
}

export function findDependencyCycles(graph) {
  const state = new Map();
  const stack = [];
  const cycles = [];
  const seenCycles = new Set();

  function visit(packageName) {
    state.set(packageName, "active");
    stack.push(packageName);

    for (const dependencyName of graph.get(packageName) ?? []) {
      if (!graph.has(dependencyName)) {
        continue;
      }

      if (state.get(dependencyName) === "active") {
        const cycleStart = stack.indexOf(dependencyName);
        const cycle = [...stack.slice(cycleStart), dependencyName];
        const key = cycleKey(cycle);

        if (!seenCycles.has(key)) {
          seenCycles.add(key);
          cycles.push(cycle);
        }
      } else if (!state.has(dependencyName)) {
        visit(dependencyName);
      }
    }

    stack.pop();
    state.set(packageName, "complete");
  }

  for (const packageName of graph.keys()) {
    if (!state.has(packageName)) {
      visit(packageName);
    }
  }

  return cycles;
}

function collectWorkspaceDependencies(manifest) {
  const runtimeDependencyNames = new Set();
  const developmentDependencyNames = new Set();
  const validationErrors = [];

  for (const field of manifestDependencyFields) {
    const dependencyNames = field === "devDependencies"
      ? developmentDependencyNames
      : runtimeDependencyNames;

    for (const [dependencyName, specifier] of Object.entries(
      manifest[field] ?? {},
    )) {
      const localProtocol =
        typeof specifier === "string"
          ? ["link:", "file:"].find((protocol) =>
              specifier.startsWith(protocol),
            )
          : undefined;

      if (localProtocol) {
        validationErrors.push(
          `${manifest.name} must not declare ${dependencyName} with ${localProtocol}; use workspace: for workspace dependencies`,
        );
        continue;
      }

      if (typeof specifier === "string" && specifier.startsWith("workspace:")) {
        const workspaceSpecifier = specifier.slice("workspace:".length);
        const aliasMatch = workspaceSpecifier.match(
          /^(@[^/@]+\/[^@/]+|[^@/]+)@([^@]+)$/,
        );

        if (aliasMatch) {
          const targetPackageName = aliasMatch[1];

          if (targetPackageName.startsWith(packagePrefix)) {
            dependencyNames.add(targetPackageName);
          }
        } else if (workspaceSpecifier.includes("@")) {
          validationErrors.push(
            `${manifest.name} has malformed workspace alias ${dependencyName}: ${specifier}`,
          );
        } else if (dependencyName.startsWith(packagePrefix)) {
          dependencyNames.add(dependencyName);
        }
      } else if (dependencyName.startsWith(packagePrefix)) {
        dependencyNames.add(dependencyName);
      }
    }
  }

  return {
    validationErrors,
    workspaceDependencies: [...runtimeDependencyNames].sort(),
    workspaceDevDependencies: [...developmentDependencyNames].sort(),
  };
}

function hasErrorCode(error, code) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function readManifest(fileSystem, manifestPath, context) {
  let source;

  try {
    source = await fileSystem.readFile(manifestPath, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") && context.missingMessage) {
      throw new Error(context.missingMessage, { cause: error });
    }

    if (hasErrorCode(error, "ENOENT")) {
      return undefined;
    }

    throw new Error(
      `Cannot read workspace manifest at ${context.relativePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(
      `Cannot parse workspace manifest at ${context.relativePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

export async function readWorkspacePackages(
  workspaceRoot,
  fileSystem = { readFile, readdir },
) {
  const workspacePackages = [];
  const expectedDirectories = new Set(expectedWorkspacePackages.values());

  for (const [expectedPackageName, directory] of expectedWorkspacePackages) {
    const relativePath = `${directory}/package.json`;
    const manifest = await readManifest(
      fileSystem,
      resolve(workspaceRoot, relativePath),
      {
        relativePath,
        missingMessage: `Missing expected workspace manifest for ${expectedPackageName} at ${relativePath}`,
      },
    );

    if (manifest.name !== expectedPackageName) {
      throw new Error(
        `Expected ${expectedPackageName} at ${relativePath}, found ${String(manifest.name)}`,
      );
    }

    const {
      validationErrors,
      workspaceDependencies,
      workspaceDevDependencies,
    } =
      collectWorkspaceDependencies(manifest);

    workspacePackages.push({
      name: expectedPackageName,
      directory,
      validationErrors,
      workspaceDependencies,
      workspaceDevDependencies,
    });
  }

  for (const parentDirectory of ["packages", "apps"]) {
    const parentPath = resolve(workspaceRoot, parentDirectory);
    const entries = await fileSystem.readdir(parentPath, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const directory = `${parentDirectory}/${entry.name}`;

      if (expectedDirectories.has(directory)) {
        continue;
      }

      const relativePath = `${directory}/package.json`;
      const manifest = await readManifest(
        fileSystem,
        resolve(workspaceRoot, relativePath),
        { relativePath },
      );

      if (manifest !== undefined) {
        throw new Error(
          `Unexpected workspace project ${String(manifest.name)} at ${directory}`,
        );
      }
    }
  }

  const examplesPath = resolve(workspaceRoot, "examples");
  let exampleEntries;
  try {
    exampleEntries = await fileSystem.readdir(examplesPath, {
      withFileTypes: true,
    });
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      exampleEntries = [];
    } else {
      throw error;
    }
  }
  for (const entry of exampleEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const directory = `examples/${entry.name}`;
    const relativePath = `${directory}/package.json`;
    const manifest = await readManifest(
      fileSystem,
      resolve(workspaceRoot, relativePath),
      { relativePath },
    );
    if (manifest === undefined) {
      continue;
    }
    const expectedPackageName = `${examplePackagePrefix}${entry.name}`;
    if (expectedPackageName === exampleCompositionPackage && manifest.private !== true) {
      throw new Error(`${exampleCompositionPackage} must remain a private workspace package`);
    }
    if (manifest.name !== expectedPackageName) {
      throw new Error(
        `Expected ${expectedPackageName} at ${relativePath}, found ${String(manifest.name)}`,
      );
    }
    const {
      validationErrors,
      workspaceDependencies,
      workspaceDevDependencies,
    } = collectWorkspaceDependencies(manifest);
    workspacePackages.push({
      name: expectedPackageName,
      directory,
      validationErrors,
      workspaceDependencies,
      workspaceDevDependencies,
    });
  }

  return workspacePackages;
}

export function validatePackageGraph(workspacePackages) {
  const errors = [];
  const packagesByName = new Map();

  for (const workspacePackage of workspacePackages) {
    if (packagesByName.has(workspacePackage.name)) {
      errors.push(`Duplicate workspace package name: ${workspacePackage.name}`);
      continue;
    }

    packagesByName.set(workspacePackage.name, workspacePackage);
  }

  for (const workspacePackage of workspacePackages) {
    errors.push(...(workspacePackage.validationErrors ?? []));

    const examplePackage = workspacePackage.name.startsWith(
      examplePackagePrefix,
    );
    const allowedDependencies = examplePackage
      ? [
        ...publicReserbasePackageNames,
        ...(workspacePackage.name === exampleCompositionPackage ? [] : [exampleCompositionPackage]),
      ]
      : allowedWorkspaceDependencies.get(workspacePackage.name);
    const allowedDevDependencies = examplePackage
      ? [...publicReserbasePackageNames]
      : allowedWorkspaceDevDependencies.get(workspacePackage.name);

    if (!allowedDependencies || !allowedDevDependencies) {
      errors.push(
        `${workspacePackage.name} has no documented workspace dependency rule`,
      );
      continue;
    }

    const allowedDependencySet = new Set(allowedDependencies);
    const allowedDevDependencySet = new Set(allowedDevDependencies);

    for (const dependencyName of workspacePackage.workspaceDependencies) {
      if (!packagesByName.has(dependencyName)) {
        errors.push(
          `${workspacePackage.name} declares unknown workspace dependency ${dependencyName}`,
        );
      } else if (!allowedDependencySet.has(dependencyName)) {
        errors.push(
          `${workspacePackage.name} must not depend on ${dependencyName}`,
        );
      }
    }

    for (const dependencyName of workspacePackage.workspaceDevDependencies ?? []) {
      if (!packagesByName.has(dependencyName)) {
        errors.push(
          `${workspacePackage.name} declares unknown workspace dependency ${dependencyName}`,
        );
      } else if (!allowedDevDependencySet.has(dependencyName)) {
        errors.push(
          `${workspacePackage.name} must not depend on ${dependencyName}`,
        );
      }
    }
  }

  const dependencyGraph = new Map(
    workspacePackages.map((workspacePackage) => [
      workspacePackage.name,
      workspacePackage.workspaceDependencies.filter((dependencyName) =>
        packagesByName.has(dependencyName),
      ),
    ]),
  );

  for (const cycle of findDependencyCycles(dependencyGraph)) {
    errors.push(`Workspace dependency cycle: ${cycle.join(" -> ")}`);
  }

  return errors;
}

export function assertValidPackageGraph(workspacePackages) {
  const errors = validatePackageGraph(workspacePackages);

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
}

async function main() {
  const workspaceRoot = resolve(import.meta.dirname, "..");
  const workspacePackages = await readWorkspacePackages(workspaceRoot);

  assertValidPackageGraph(workspacePackages);
  process.stdout.write(
    `Package boundaries are valid for ${workspacePackages.length} workspace projects.\n`,
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
