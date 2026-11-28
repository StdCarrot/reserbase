import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { loadConfig, type InstallationConfig } from "../config/load-config.js";

interface VersionRequirement {
  readonly packageName: string;
  readonly version?: readonly [number, number, number];
}

export interface CompatibilityReport {
  readonly ok: boolean;
  readonly node: Readonly<{
    supported: boolean;
    version?: string;
    warnings: readonly "OIDC_PROVIDER_NON_LTS"[];
  }>;
  readonly packages: readonly Readonly<{
    name: string;
    status: "SUPPORTED" | "MISSING" | "UNSUPPORTED";
    version?: string;
  }>[];
}

const dependencies = [
  { packageName: "@reserbase/admin" },
  { packageName: "@reserbase/cli" },
  { packageName: "@reserbase/core" },
  { packageName: "@reserbase/next" },
  { packageName: "@reserbase/server" },
  { packageName: "@reserbase/typeorm" },
  { packageName: "next", version: [16, 4, 5] },
  { packageName: "react", version: [19, 2, 0] },
  { packageName: "react-dom", version: [19, 2, 0] },
  { packageName: "typeorm", version: [1, 1, 0] },
] as const satisfies readonly VersionRequirement[];

const drivers = {
  sqlite: { packageName: "better-sqlite3", version: [12, 11, 1] },
  postgres: { packageName: "pg", version: [8, 22, 0] },
  mysql: { packageName: "mysql2", version: [3, 23, 1] },
} as const satisfies Record<string, VersionRequirement>;

function versionParts(value: unknown): [number, number, number] | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u.exec(value);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function meetsMinimum(
  installed: readonly [number, number, number],
  minimum: readonly [number, number, number],
) {
  return installed[0] > minimum[0]
    || (installed[0] === minimum[0] && (
      installed[1] > minimum[1]
      || (installed[1] === minimum[1] && installed[2] >= minimum[2])
    ));
}

async function packageVersion(root: string, name: string): Promise<unknown> {
  // Check packages visible from the host, including dependencies hoisted in its
  // workspace. The CLI's NODE_PATH can contain packages absent from the host.
  let directory = resolve(root);
  for (;;) {
    try {
      const manifest: unknown = JSON.parse(await readFile(
        resolve(directory, "node_modules", name, "package.json"), "utf8",
      ));
      if (typeof manifest === "object" && manifest !== null && "version" in manifest) {
        return manifest.version;
      }
      return null;
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") {
        return null;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

export async function checkCompatibility(
  root: string,
  config: InstallationConfig,
  nodeVersion = process.versions.node,
): Promise<CompatibilityReport> {
  const version = versionParts(nodeVersion);
  const supported = version !== undefined && (
    (version[0] === 22 && meetsMinimum(version, [22, 13, 0]))
    || meetsMinimum(version, [24, 11, 0])
  );
  const warnsAboutOidc = supported && nodeVersion === process.versions.node
    && process.release.lts === undefined;
  const checkedDependencies: VersionRequirement[] = [...dependencies, drivers[config.database.namespace.dialect]];
  const versions = new Map(await Promise.all(checkedDependencies.map(async ({ packageName }) => [
    packageName, await packageVersion(root, packageName),
  ] as const)));
  const cliVersion = versions.get("@reserbase/cli");
  const expectedVersion = typeof cliVersion === "string" ? cliVersion.replace(/^v/u, "") : undefined;
  const packages = checkedDependencies.map((dependency) => {
    const metadata = versions.get(dependency.packageName);
    const installed = versionParts(metadata);
    const distributionVersion = typeof metadata === "string" ? metadata.replace(/^v/u, "") : undefined;
    const compatible = installed !== undefined
      && (dependency.version === undefined
        ? expectedVersion === undefined || distributionVersion === expectedVersion
        : installed[0] === dependency.version[0] && meetsMinimum(installed, dependency.version));
    return Object.freeze({
      name: dependency.packageName,
      status: metadata === undefined ? "MISSING" as const
        : compatible ? "SUPPORTED" as const : "UNSUPPORTED" as const,
      ...(installed === undefined ? {} : {
        version: (dependency.version === undefined ? distributionVersion : undefined) ?? installed.join("."),
      }),
    });
  });
  return Object.freeze({
    ok: supported && packages.every(({ status }) => status === "SUPPORTED"),
    node: Object.freeze({
      supported,
      ...(version === undefined ? {} : { version: version.join(".") }),
      warnings: Object.freeze(warnsAboutOidc ? ["OIDC_PROVIDER_NON_LTS"] as const : []),
    }),
    packages: Object.freeze(packages),
  });
}

export async function compatibility(
  root: string,
  { nodeVersion }: Readonly<{ nodeVersion?: string }> = {},
): Promise<CompatibilityReport> {
  return checkCompatibility(root, await loadConfig(root), nodeVersion);
}
