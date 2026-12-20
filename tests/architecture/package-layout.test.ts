import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, test } from "vitest";

import { expectedWorkspacePackages } from "../../scripts/check-package-boundaries.mjs";

const expectedWorkspaceEntries = [...expectedWorkspacePackages];
const publicPackageEntries = expectedWorkspaceEntries.filter(([, directory]) =>
  directory.startsWith("packages/"),
);
const expectedNodeRuntimeRange = "^22.24.0 || >=24.11.0";
const runtimeManifestEntries: readonly (readonly [string, string])[] = [
  ["reserbase", "."],
  ...expectedWorkspaceEntries,
  ["@reserbase/example-academy", "examples/academy"],
  ["@reserbase/example-auto-service", "examples/auto-service"],
  ["@reserbase/example-clinic", "examples/clinic"],
  ["@reserbase/example-meeting-room", "examples/meeting-room"],
  ["@reserbase/example-museum", "examples/museum"],
  ["@reserbase/example-salon", "examples/salon"],
  ["@reserbase/example-shared", "examples/shared"],
  ["@reserbase/reference-benchmark", "benchmarks/reference"],
  ["reserbase-booking-demo", "docs/en/booking-demo"],
];
const execFileAsync = promisify(execFile);

type PackageManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: {
    node?: string;
  };
  name?: string;
  source?: string;
  exports?: {
    "."?: {
      types?: string;
      import?: string;
    };
  };
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  scripts?: Record<string, string>;
};

type WorkspacePackage = {
  name: string;
  directory: string;
  validationErrors?: string[];
  workspaceDevDependencies?: string[];
  workspaceDependencies: string[];
};

type BoundaryFunctions = {
  findDependencyCycles: (
    graph: ReadonlyMap<string, readonly string[]>,
  ) => string[][];
  readWorkspacePackages: (
    workspaceRoot: string,
    fileSystem?: {
      readFile: (path: string, encoding: string) => Promise<string>;
      readdir: (
        path: string,
        options: { withFileTypes: true },
      ) => Promise<Array<{ isDirectory: () => boolean; name: string }>>;
    },
  ) => Promise<WorkspacePackage[]>;
  validatePackageGraph: (packages: readonly WorkspacePackage[]) => string[];
};

type RootVitestConfig = {
  resolve?: {
    alias?: Array<{
      find?: RegExp;
      replacement?: string;
    }>;
  };
  test?: {
    projects?: Array<{
      test?: {
        exclude?: string[];
        name?: string;
      };
    }>;
  };
};

const repositoryRoot = resolve(import.meta.dirname, "../..");

function expectVersionAtLeast(version: string, floor: string) {
  expect(version).toMatch(/^\d+\.\d+\.\d+$/u);
  expect(version.localeCompare(floor, "en", { numeric: true }),
    `Expected ${version} to meet version floor ${floor}`).toBeGreaterThanOrEqual(0);
}

function hasExactArchiveInventory(
  archivePaths: readonly string[],
  expectedPaths: readonly string[],
) {
  const actual = [...archivePaths].sort();
  const expected = [...expectedPaths].sort();

  return actual.length === expected.length
    && actual.every((path, index) => path === expected[index]);
}

function expectedDistPaths(sourcePaths: readonly string[]) {
  const normalizedPaths = sourcePaths.map((sourcePath) => (
    sourcePath.replaceAll("\\", "/")
  ));
  const testSource = normalizedPaths.find((sourcePath) => (
    /(?:^|\/)(?:__tests__|tests?)(?:\/|$)/.test(sourcePath)
    || /\.(?:spec|test)\.ts$/.test(sourcePath)
  ));
  if (testSource !== undefined) {
    throw new Error(`Production source must not contain test files: ${testSource}`);
  }

  return normalizedPaths.flatMap((sourcePath) => {
    if (sourcePath.endsWith(".d.ts")) {
      return [sourcePath.replace(/^src\//, "dist/")];
    }
    const outputBase = sourcePath
      .replace(/^src\//, "dist/")
      .replace(/\.tsx?$/, "");

    return [`${outputBase}.d.ts`, `${outputBase}.js`];
  }).sort();
}

async function expectedPackageArchivePaths(packageRoot: string) {
  const sourceRoot = resolve(packageRoot, "src");
  const sourcePaths = (await readdir(sourceRoot, { recursive: true }))
    .filter((path) => path.endsWith(".ts") || path.endsWith(".tsx"))
    .map((path) => `src/${path.replaceAll("\\", "/")}`);

  return [
    ...expectedDistPaths(sourcePaths),
    "LICENSE",
    "NOTICE",
    "package.json",
  ].sort();
}

async function readManifest(packageName: string, directory: string) {
  const manifestPath = resolve(repositoryRoot, directory, "package.json");

  expect(
    existsSync(manifestPath),
    `Missing manifest for ${packageName}`,
  ).toBe(true);

  if (!existsSync(manifestPath)) {
    return undefined;
  }

  return JSON.parse(await readFile(manifestPath, "utf8")) as PackageManifest;
}

async function createWorkspaceFixture(
  manifests: Record<string, Record<string, unknown>>,
) {
  const workspaceRoot = await mkdtemp(
    resolve(tmpdir(), "reserbase-package-boundaries-"),
  );

  for (const [directory, manifest] of Object.entries(manifests)) {
    const packageDirectory = resolve(workspaceRoot, directory);

    await mkdir(packageDirectory, { recursive: true });
    await writeFile(
      resolve(packageDirectory, "package.json"),
      `${JSON.stringify(manifest, undefined, 2)}\n`,
    );
  }

  return workspaceRoot;
}

async function createExpectedWorkspaceFixture({
  extra = {},
  manifestOverrides = {},
  omittedDirectories = [],
}: {
  extra?: Record<string, Record<string, unknown>>;
  manifestOverrides?: Record<string, Record<string, unknown>>;
  omittedDirectories?: string[];
} = {}) {
  const manifests = Object.fromEntries(
    expectedWorkspaceEntries
      .filter(([, directory]) => !omittedDirectories.includes(directory))
      .map(([packageName, directory]) => [
        directory,
        { name: packageName, ...manifestOverrides[directory] },
      ]),
  );

  return createWorkspaceFixture({ ...manifests, ...extra });
}

describe.each(expectedWorkspaceEntries)("%s", (packageName, directory) => {
  test("has the expected workspace name and path", async () => {
    const manifest = await readManifest(packageName, directory);

    expect(manifest?.name).toBe(packageName);
  });
});

describe.each(runtimeManifestEntries)(
  "%s runtime support",
  (packageName, directory) => {
    test("declares the supported Node.js range", async () => {
      const manifest = await readManifest(packageName, directory);

      expect(manifest?.engines?.node).toBe(expectedNodeRuntimeRange);
    });
  },
);

describe.each(publicPackageEntries)(
  "%s public entry point",
  (packageName, directory) => {
    test("does not advertise an unpublished source path", async () => {
      const manifest = await readManifest(packageName, directory);
      const packageRoot = resolve(repositoryRoot, directory);
      const sourcePath = resolve(packageRoot, "src/index.ts");

      expect(manifest?.source).toBeUndefined();
      expect(existsSync(sourcePath)).toBe(true);
      expect(manifest?.exports?.["."]?.types).toBe("./dist/index.d.ts");
      expect(manifest?.exports?.["."]?.import).toBe("./dist/index.js");

      const entryPoint = (await import(pathToFileURL(sourcePath).href)) as {
        packageName?: string;
      };

      expect(entryPoint.packageName).toBe(packageName);
    });
  },
);

describe.each([
  ["@reserbase/core", "packages/core"],
  ["@reserbase/typeorm", "packages/typeorm"],
  ["@reserbase/server", "packages/server"],
  ["@reserbase/next", "packages/next"],
  ["@reserbase/auth", "packages/auth"],
  ["@reserbase/notifications", "packages/notifications"],
])("%s package archive", (packageName, directory) => {
  test("dry-run archive contains only usable build output", async () => {
    const packageRoot = resolve(repositoryRoot, directory);
    await execFileAsync("pnpm", ["--filter", packageName, "build"], {
      cwd: repositoryRoot,
    });
    const { stdout } = await execFileAsync(
      "pnpm",
      ["--dir", packageRoot, "pack", "--dry-run", "--json"],
      { cwd: repositoryRoot },
    );
    const archive = JSON.parse(stdout) as {
      files: Array<{ path: string }>;
    };

    const archivePaths = archive.files.map(({ path }) => path).sort();
    const expectedPaths = await expectedPackageArchivePaths(packageRoot);

    expect(archivePaths).toEqual(expectedPaths);
  }, 30_000);
});

test("package archive inventory rejects orphan compiled pairs", () => {
  const requiredPaths = [
    "dist/index.d.ts",
    "dist/index.js",
    "package.json",
  ];
  const archivePaths = [
    ...requiredPaths,
    "dist/orphan.d.ts",
    "dist/orphan.js",
  ];

  expect(hasExactArchiveInventory(archivePaths, requiredPaths)).toBe(false);
});

test("package archive inventory rejects test files under production source", () => {
  expect(() => expectedDistPaths([
    "src/index.ts",
    "src/public-contracts.test.ts",
  ])).toThrow("Production source must not contain test files");
});

test("uses an isolated Node 22-compatible root test toolchain", async () => {
  const rootManifest = JSON.parse(
    await readFile(resolve(repositoryRoot, "package.json"), "utf8"),
  ) as { devDependencies?: Record<string, string>; packageManager?: string };
  const viteManifest = JSON.parse(
    await readFile(
      resolve(repositoryRoot, "node_modules/vite/package.json"),
      "utf8",
    ),
  ) as { engines?: { node?: string }; version?: string };

  expect(rootManifest.packageManager).toBe("pnpm@11.29.1");
  expect(rootManifest.devDependencies?.vite).toBe("catalog:");
  expectVersionAtLeast(viteManifest.version ?? "", "6.4.6");
  expect(viteManifest.engines?.node).toContain(">=22.0.0");
  const configModule = await import(pathToFileURL(
    resolve(repositoryRoot, "vitest.config.ts"),
  ).href) as { default: RootVitestConfig };
  const projects = configModule.default.test?.projects?.map(({ test }) => ({
    exclude: test?.exclude,
    name: test?.name,
  }));

  expect(projects).toEqual([
    {
      exclude: expect.arrayContaining([
        "**/node_modules/**",
        "**/*.integration.test.ts",
      ]),
      name: "unit",
    },
    {
      exclude: expect.arrayContaining(["**/node_modules/**"]),
      name: "integration",
    },
  ]);
  expect(configModule.default.resolve?.alias).toEqual(
    expect.arrayContaining([
      {
        find: /^@reserbase\/core$/,
        replacement: resolve(repositoryRoot, "packages/core/src/index.ts"),
      },
    ]),
  );
});

test("publishes TypeORM as one required host peer", async () => {
  for (const [packageName, directory] of [
    ["@reserbase/typeorm", "packages/typeorm"],
    ["@reserbase/auth", "packages/auth"],
  ] as const) {
    const manifest = await readManifest(packageName, directory);

    expect(manifest?.dependencies?.typeorm).toBeUndefined();
    expect(manifest?.peerDependencies?.typeorm).toBe("^1.1.4");
    expect(manifest?.peerDependenciesMeta?.typeorm).toBeUndefined();
    expect(manifest?.devDependencies?.typeorm).toBe("catalog:");
  }
});

test("pins the selected protocol engine without a direct jose dependency", async () => {
  const manifest = await readManifest("@reserbase/auth", "packages/auth");
  const workspaceConfig = await readFile(
    resolve(repositoryRoot, "pnpm-workspace.yaml"),
    "utf8",
  );

  expect(workspaceConfig).toContain('"@types/oidc-provider": 9.5.0');
  expect(workspaceConfig).toContain("oidc-provider: 9.9.1");
  expect(manifest?.dependencies?.["oidc-provider"]).toBe("catalog:");
  expect(manifest?.devDependencies?.["@types/oidc-provider"])
    .toBe("catalog:");
  expect(manifest?.dependencies?.jose).toBeUndefined();
  expect(manifest?.devDependencies?.jose).toBeUndefined();
});

test.each(["apps/reference-next", "packages/typeorm"])(
  "%s resolves the selected workspace MySQL driver",
  async (directory) => {
    const fromHost = createRequire(resolve(repositoryRoot, directory, "package.json"));
    const driver = JSON.parse(await readFile(fromHost.resolve("mysql2/package.json"), "utf8")) as {
      version?: string;
    };

    expect(driver.version).toBe("3.27.0");
  },
);

test("the protocol engine resolves router 15.7.2 or later", async () => {
  const fromAuth = createRequire(resolve(repositoryRoot, "packages/auth/package.json"));
  const routerPath = findPackageJSON("@koa/router", fromAuth.resolve("oidc-provider"));
  if (routerPath === undefined) throw new Error("The protocol engine has no router manifest");
  const router = JSON.parse(await readFile(routerPath, "utf8")) as { version?: string };

  expectVersionAtLeast(router.version ?? "", "15.7.2");
});

test("the protocol engine and its router resolve Koa 3.3.1 or later", async () => {
  const fromAuth = createRequire(resolve(repositoryRoot, "packages/auth/package.json"));
  const fromProvider = createRequire(fromAuth.resolve("oidc-provider"));
  const fromRouter = createRequire(fromProvider.resolve("@koa/router"));
  for (const load of [fromProvider, fromRouter]) {
    const koa = JSON.parse(await readFile(load.resolve("koa/package.json"), "utf8")) as {
      version?: string;
    };
    expectVersionAtLeast(koa.version ?? "", "3.3.1");
  }
});

test("keeps protocol-engine types outside the public auth construction surface", async () => {
  const packageRoot = resolve(repositoryRoot, "packages/auth");
  await execFileAsync("pnpm", ["--filter", "@reserbase/auth", "build"], {
    cwd: repositoryRoot,
  });
  const publicDeclarations = [
    await readFile(resolve(packageRoot, "dist/index.d.ts"), "utf8"),
    await readFile(
      resolve(packageRoot, "dist/create-auth-adapter.d.ts"),
      "utf8",
    ),
  ].join("\n");

  expect(publicDeclarations).toContain("createAuthAdapter");
  expect(publicDeclarations).toContain("AuthAdapter");
  expect(publicDeclarations).not.toContain("oidc-provider");
  expect(publicDeclarations).not.toMatch(/\bProvider\b/u);
  expect(publicDeclarations).not.toContain("AdapterPayload");
}, 30_000);

test("keeps Next.js and React as host peers of the Next adapter", async () => {
  const adapter = await readManifest("@reserbase/next", "packages/next");
  const host = await readManifest(
    "@reserbase/reference-next",
    "apps/reference-next",
  );

  for (const dependencyName of ["next", "react", "react-dom"] as const) {
    expect(adapter?.dependencies?.[dependencyName]).toBeUndefined();
    expect(adapter?.devDependencies?.[dependencyName]).toBe("catalog:");
    expect(host?.dependencies?.[dependencyName]).toBe("catalog:");
  }

  expect(adapter?.peerDependencies?.next).toBe("^16.4.5");
  expect(adapter?.peerDependencies?.react).toBe("^19.2.0");
  expect(adapter?.peerDependencies?.["react-dom"]).toBe("^19.2.0");
});

test("pins the reference host build dependency closure", async () => {
  const host = await readManifest(
    "@reserbase/reference-next",
    "apps/reference-next",
  );
  const nextConfigModule = await import(pathToFileURL(resolve(
    repositoryRoot,
    "apps/reference-next/next.config.ts",
  )).href) as {
    default: {
      outputFileTracingIncludes?: Record<string, string[]>;
    };
  };
  const workspaceConfig = await readFile(
    resolve(repositoryRoot, "pnpm-workspace.yaml"),
    "utf8",
  );
  const lockfile = await readFile(
    resolve(repositoryRoot, "pnpm-lock.yaml"),
    "utf8",
  );

  expect(host?.scripts?.prebuild).toBe(
    "pnpm --filter @reserbase/reference-next^... build",
  );
  expect(nextConfigModule.default.outputFileTracingIncludes).toEqual({
    "/*": ["./node_modules/better-sqlite3/**/*"],
  });
  expect(workspaceConfig).toContain("better-sqlite3: 13.2.0");
  expect(lockfile).toContain("  better-sqlite3@13.2.0:");
});

describe("workspace dependency boundaries", () => {
  async function loadBoundaryFunctions() {
    return (await import(
      "../../scripts/check-package-boundaries.mjs"
    )) as BoundaryFunctions;
  }

  test("rejects an edge against the documented dependency direction", async () => {
    const { validatePackageGraph } = await loadBoundaryFunctions();
    const errors = validatePackageGraph([
      {
        name: "@reserbase/core",
        directory: "packages/core",
        workspaceDependencies: ["@reserbase/server"],
      },
      {
        name: "@reserbase/server",
        directory: "packages/server",
        workspaceDependencies: [],
      },
    ]);

    expect(errors).toContain(
      "@reserbase/core must not depend on @reserbase/server",
    );
  });

  test("allows the TypeORM package to use testing as a development-only dependency", async () => {
    const { readWorkspacePackages, validatePackageGraph } =
      await loadBoundaryFunctions();
    const workspaceRoot = await createExpectedWorkspaceFixture({
      manifestOverrides: {
        "packages/typeorm": {
          devDependencies: {
            "@reserbase/testing": "workspace:*",
          },
        },
      },
    });

    try {
      const workspacePackages = await readWorkspacePackages(workspaceRoot);
      const typeormPackage = workspacePackages.find(
        ({ name }) => name === "@reserbase/typeorm",
      );

      expect(typeormPackage?.workspaceDependencies).toEqual([]);
      expect(typeormPackage?.workspaceDevDependencies).toEqual([
        "@reserbase/testing",
      ]);
      expect(validatePackageGraph(workspacePackages)).toEqual([]);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("rejects a TypeORM runtime dependency on the testing package", async () => {
    const { readWorkspacePackages, validatePackageGraph } =
      await loadBoundaryFunctions();
    const workspaceRoot = await createExpectedWorkspaceFixture({
      manifestOverrides: {
        "packages/typeorm": {
          dependencies: {
            "@reserbase/testing": "workspace:*",
          },
        },
      },
    });

    try {
      const workspacePackages = await readWorkspacePackages(workspaceRoot);

      expect(validatePackageGraph(workspacePackages)).toContain(
        "@reserbase/typeorm must not depend on @reserbase/testing",
      );
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("defines the expected workspace name-to-directory map", async () => {
    expect(expectedWorkspacePackages).toHaveLength(13);
    expect(expectedWorkspacePackages.get("@reserbase/reference-next")).toBe(
      "apps/reference-next",
    );
    expect(publicPackageEntries).toHaveLength(12);
  });

  test.each([
    ["@reserbase/sdk", "@reserbase/server"],
    ["@reserbase/testing", "@reserbase/core"],
    ["@reserbase/cli", "@reserbase/admin"],
    ["@reserbase/reference-next", "@reserbase/sdk"],
  ])(
    "%s rejects disallowed workspace dependencies",
    async (packageName, dependencyName) => {
      const { validatePackageGraph } = await loadBoundaryFunctions();
      const errors = validatePackageGraph([
        {
          name: packageName,
          directory: packageName,
          workspaceDependencies: [dependencyName],
        },
        {
          name: dependencyName,
          directory: dependencyName,
          workspaceDependencies: [],
        },
      ]);

      expect(errors).toContain(
        `${packageName} must not depend on ${dependencyName}`,
      );
    },
  );

  describe("workspace aliases", () => {
    test.each([
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ])("canonicalizes aliases declared in %s", async (dependencyField) => {
      const { readWorkspacePackages, validatePackageGraph } =
        await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        manifestOverrides: {
          "packages/core": {
            [dependencyField]: {
              "server-alias": "workspace:@reserbase/server@*",
            },
          },
        },
      });

      try {
        const workspacePackages = await readWorkspacePackages(workspaceRoot);

        expect(validatePackageGraph(workspacePackages)).toContain(
          "@reserbase/core must not depend on @reserbase/server",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    test("rejects malformed workspace alias specifiers", async () => {
      const { readWorkspacePackages, validatePackageGraph } =
        await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        manifestOverrides: {
          "packages/core": {
            dependencies: {
              "server-alias": "workspace:@reserbase/server",
            },
          },
        },
      });

      try {
        const workspacePackages = await readWorkspacePackages(workspaceRoot);

        expect(validatePackageGraph(workspacePackages)).toContain(
          "@reserbase/core has malformed workspace alias server-alias: workspace:@reserbase/server",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    test("keeps ordinary external aliases outside the workspace graph", async () => {
      const { readWorkspacePackages, validatePackageGraph } =
        await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        manifestOverrides: {
          "packages/core": {
            dependencies: {
              "server-alias": "npm:@reserbase/server@1.0.0",
            },
          },
        },
      });

      try {
        const workspacePackages = await readWorkspacePackages(workspaceRoot);

        expect(validatePackageGraph(workspacePackages)).toEqual([]);
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });
  });

  describe("local dependency specifiers", () => {
    test.each([
      ["dependencies", "link:"],
      ["dependencies", "file:"],
      ["devDependencies", "link:"],
      ["devDependencies", "file:"],
      ["peerDependencies", "link:"],
      ["peerDependencies", "file:"],
      ["optionalDependencies", "link:"],
      ["optionalDependencies", "file:"],
    ])(
      "rejects %s entries declared with %s",
      async (dependencyField, protocol) => {
        const { readWorkspacePackages, validatePackageGraph } =
          await loadBoundaryFunctions();
        const workspaceRoot = await createExpectedWorkspaceFixture({
          manifestOverrides: {
            "packages/server": {
              [dependencyField]: {
                "core-alias": `${protocol}../core`,
              },
            },
          },
        });

        try {
          const workspacePackages = await readWorkspacePackages(workspaceRoot);

          expect(validatePackageGraph(workspacePackages)).toContain(
            `@reserbase/server must not declare core-alias with ${protocol}; use workspace: for workspace dependencies`,
          );
        } finally {
          await rm(workspaceRoot, { recursive: true, force: true });
        }
      },
    );
  });

  describe("workspace completeness", () => {
    test("rejects a missing package manifest", async () => {
      const { readWorkspacePackages } = await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        omittedDirectories: ["packages/core"],
      });

      try {
        await expect(readWorkspacePackages(workspaceRoot)).rejects.toThrow(
          "Missing expected workspace manifest for @reserbase/core at packages/core/package.json",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    test("rejects a missing reference application manifest", async () => {
      const { readWorkspacePackages } = await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        omittedDirectories: ["apps/reference-next"],
      });

      try {
        await expect(readWorkspacePackages(workspaceRoot)).rejects.toThrow(
          "Missing expected workspace manifest for @reserbase/reference-next at apps/reference-next/package.json",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    test("rejects a package name at the wrong workspace path", async () => {
      const { readWorkspacePackages } = await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        manifestOverrides: {
          "packages/core": { name: "@reserbase/server" },
        },
      });

      try {
        await expect(readWorkspacePackages(workspaceRoot)).rejects.toThrow(
          "Expected @reserbase/core at packages/core/package.json, found @reserbase/server",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    test("rejects an unexpected Reserbase workspace project", async () => {
      const { readWorkspacePackages } = await loadBoundaryFunctions();
      const workspaceRoot = await createExpectedWorkspaceFixture({
        extra: {
          "packages/extra": { name: "@reserbase/extra" },
        },
      });

      try {
        await expect(readWorkspacePackages(workspaceRoot)).rejects.toThrow(
          "Unexpected workspace project @reserbase/extra at packages/extra",
        );
      } finally {
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    describe("unexpected workspace project names", () => {
      test.each([
        ["packages/rogue", "rogue"],
        ["apps/rogue", "@other/rogue"],
      ])("rejects %s with package name %s", async (directory, packageName) => {
        const { readWorkspacePackages } = await loadBoundaryFunctions();
        const workspaceRoot = await createExpectedWorkspaceFixture({
          extra: {
            [directory]: { name: packageName },
          },
        });

        try {
          await expect(readWorkspacePackages(workspaceRoot)).rejects.toThrow(
            `Unexpected workspace project ${packageName} at ${directory}`,
          );
        } finally {
          await rm(workspaceRoot, { recursive: true, force: true });
        }
      });
    });

    test("propagates non-ENOENT manifest read failures", async () => {
      const { readWorkspacePackages } = await loadBoundaryFunctions();
      const accessError = Object.assign(new Error("permission denied"), {
        code: "EACCES",
      });

      await expect(
        readWorkspacePackages("/virtual-workspace", {
          readFile: async () => {
            throw accessError;
          },
          readdir: async () => [],
        }),
      ).rejects.toThrow("permission denied");
    });
  });

  test("rejects dependency cycles", async () => {
    const { findDependencyCycles } = await loadBoundaryFunctions();
    const cycles = findDependencyCycles(
      new Map([
        ["@reserbase/alpha", ["@reserbase/beta"]],
        ["@reserbase/beta", ["@reserbase/alpha"]],
      ]),
    );

    expect(cycles).toEqual([
      ["@reserbase/alpha", "@reserbase/beta", "@reserbase/alpha"],
    ]);
  });

  test("accepts the current workspace manifests", async () => {
    const { readWorkspacePackages, validatePackageGraph } =
      await loadBoundaryFunctions();
    const workspacePackages = await readWorkspacePackages(repositoryRoot);

    expect(validatePackageGraph(workspacePackages)).toEqual([]);
  });
});
