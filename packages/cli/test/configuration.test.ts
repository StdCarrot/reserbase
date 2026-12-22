import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { check } from "../src/commands/check.js";
import { compatibility } from "../src/commands/compatibility.js";
import { createInstallationDataSource } from "../src/config/data-source.js";
import { loadConfig, resolveInstallationConfig } from "../src/config/load-config.js";

const openRoots: string[] = [];
const releaseVersion = "0.1.0";
const hostPackages = [
  "@reserbase/admin",
  "@reserbase/cli",
  "@reserbase/core",
  "@reserbase/next",
  "@reserbase/server",
  "@reserbase/typeorm",
];
const base = {
  version: 1,
  mounts: {
    apiPath: "/api/booking/v1",
    administrationPath: "/admin/calendar",
    caldavPath: "/calendar/dav",
  },
  database: { namespace: { dialect: "sqlite" }, connectionEnv: "BOOKING_DB_FILE" },
  adapters: { server: "./reserbase.server.js", database: "./host-database.mjs" },
  requiredEnv: ["BOOKING_SECRET"],
};

async function fixture(config = base, additionalPackages: readonly (readonly [string, string])[] = []) {
  const root = await mkdtemp(join(tmpdir(), "reserbase-config-"));
  openRoots.push(root);
  await writeFile(join(root, "reserbase.config.json"), JSON.stringify(config));
  await writeFile(join(root, "host-database.mjs"), 'throw new Error("host code ran")');
  for (const [name, version] of [
    ...hostPackages.map((name) => [name, releaseVersion]),
    ["next", "16.4.5"],
    ["react", "19.2.0"],
    ["react-dom", "19.2.0"],
    ["typeorm", "1.1.4"],
    ["better-sqlite3", "13.2.0"],
    ...additionalPackages,
  ]) {
    const directory = join(root, "node_modules", name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }));
  }
  return root;
}

afterEach(async () => {
  await Promise.all(openRoots.splice(0).map((root) => rm(root, { recursive: true })));
});

test("normalizes all namespace modes using the runtime namespace rules", () => {
  for (const [namespace, expected] of [
    [{ dialect: "postgres", schema: "reservations" }, { strategy: "schema", schema: "reservations" }],
    [{ dialect: "mysql", database: "warehouse" }, { strategy: "database", database: "warehouse" }],
    [{ dialect: "mysql", tablePrefix: "bk_" }, { strategy: "prefix", tablePrefix: "bk_" }],
    [{ dialect: "sqlite" }, { strategy: "prefix", tablePrefix: "rb_" }],
  ]) {
    const loaded = resolveInstallationConfig({
      ...base, database: { ...base.database, namespace },
    });
    expect(loaded.database.namespace).toMatchObject(expected);
  }
  expect(() => resolveInstallationConfig({
    ...base,
    database: { ...base.database, namespace: { dialect: "mysql", database: "a", tablePrefix: "b_" } },
  })).toThrow();
  expect(() => resolveInstallationConfig({
    ...base,
    mounts: { ...base.mounts, caldavPath: "/api/booking/v1/dav" },
  })).toThrow();
});

test("builds verified MySQL TLS settings for remote connections", () => {
  const config = resolveInstallationConfig({
    ...base,
    database: { namespace: { dialect: "mysql" }, connectionEnv: "BOOKING_DB_URL" },
  });
  const remote = createInstallationDataSource(config, {}, {
    env: { BOOKING_DB_URL: "mysql://reservations.example.test/bookings" },
  });
  expect(remote.options).toMatchObject({
    type: "mysql", ssl: { rejectUnauthorized: true, verifyIdentity: true },
  });
  const local = createInstallationDataSource(config, {}, {
    env: { BOOKING_DB_URL: "mysql://127.0.0.1/bookings" },
  });
  expect(local.options).toMatchObject({ type: "mysql", ssl: undefined });
});

test("passes IPv6 loopback and decoded credentials to the MySQL driver", () => {
  const config = resolveInstallationConfig({
    ...base,
    database: { namespace: { dialect: "mysql" }, connectionEnv: "BOOKING_DB_URL" },
  });
  const source = createInstallationDataSource(config, {}, {
    env: { BOOKING_DB_URL: "mysql://booking%40host:quoted%3Avalue@[::1]:53306/booking%2Dschema" },
  });
  expect(source.options).toMatchObject({
    type: "mysql", host: "::1", port: 53_306, username: "booking@host", password: "quoted:value",
    database: "booking-schema", ssl: undefined,
  });
  expect(source.driver.database).toBe("booking-schema");
  expect(source.options).not.toHaveProperty("url");
  expect(() => createInstallationDataSource(config, {}, {
    env: { BOOKING_DB_URL: "mysql://[2001:db8::1]/booking" },
  })).toThrow("Verified MySQL TLS requires a DNS hostname.");
});

test("rejects a MySQL prefix that would exceed physical table-name limits", () => {
  expect(() => resolveInstallationConfig({
    ...base,
    database: {
      ...base.database,
      namespace: { dialect: "mysql", tablePrefix: "s".repeat(63) },
    },
  })).toThrow("Reserbase installation configuration is invalid.");
});

test("checks required environment names and supported installed versions without importing adapters", async () => {
  const root = await fixture();
  const result = await check(root, { env: { BOOKING_DB_FILE: "private-db-value" } });
  expect(result).toMatchObject({
    ok: false,
    missingEnvironment: ["BOOKING_SECRET"],
    database: { dialect: "sqlite", namespaceStrategy: "prefix" },
    warnings: ["SQLITE_SINGLE_NODE"],
  });
  expect(JSON.stringify(result)).not.toContain("private-db-value");
  await expect(check(root, {
    env: { BOOKING_DB_FILE: "private-db-value", BOOKING_SECRET: "private-secret-value" },
  })).resolves.toMatchObject({
    ok: true,
    compatibility: {
      packages: expect.arrayContaining(hostPackages.map((name) => ({
        name, status: "SUPPORTED", version: releaseVersion,
      }))),
    },
  });
  await writeFile(join(root, "node_modules", "next", "package.json"), JSON.stringify({
    name: "next", version: "16.4.4",
  }));
  await expect(compatibility(root)).resolves.toMatchObject({
    ok: false,
    packages: expect.arrayContaining([{ name: "next", status: "UNSUPPORTED", version: "16.4.4" }]),
  });
  await writeFile(join(root, "node_modules", "next", "package.json"), JSON.stringify({
    name: "next", version: "17.0.0",
  }));
  await expect(compatibility(root)).resolves.toMatchObject({ ok: false });
});

test.each([
  ["22.13.0", false],
  ["22.23.0", false],
  ["22.24.0", true],
  ["22.24.1", true],
  ["23.12.0", false],
  ["24.10.0", false],
  ["24.11.0", true],
  ["26.9.0", true],
])("reports Node.js %s support as %s", async (nodeVersion, supported) => {
  const root = await fixture();
  await expect(compatibility(root, { nodeVersion })).resolves.toMatchObject({
    ok: supported,
    node: { supported, version: nodeVersion },
  });
});

test("rejects a host missing the administration package imported by generated routes", async () => {
  const root = await fixture();
  await rm(join(root, "node_modules", "@reserbase", "admin"), { recursive: true });
  const expected = {
    ok: false,
    packages: expect.arrayContaining([{ name: "@reserbase/admin", status: "MISSING" }]),
  };
  await expect(compatibility(root)).resolves.toMatchObject(expected);
  await expect(check(root, {
    env: { BOOKING_DB_FILE: "path", BOOKING_SECRET: "configured" },
  })).resolves.toMatchObject({ ok: false, missingEnvironment: [], compatibility: expected });
});

test.each([
  ["typeorm", "1.1.0"],
  ["better-sqlite3", "12.11.1"],
])("rejects the previous %s baseline %s", async (name, version) => {
  const root = await fixture();
  await writeFile(join(root, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
  await expect(compatibility(root)).resolves.toMatchObject({
    ok: false,
    packages: expect.arrayContaining([{ name, status: "UNSUPPORTED", version }]),
  });
});

test.each([
  ["2.3.3", "UNSUPPORTED"],
  ["3.23.1", "UNSUPPORTED"],
  ["3.24.6", "UNSUPPORTED"],
  ["3.25.0", "SUPPORTED"],
  ["3.27.0", "SUPPORTED"],
  ["4.0.0", "UNSUPPORTED"],
])("reports MySQL hosts with mysql2 %s as %s", async (version, status) => {
  const root = await fixture({
    ...base,
    database: { namespace: { dialect: "mysql" }, connectionEnv: "BOOKING_DB_URL" },
  }, [["mysql2", version]]);
  const expected = {
    ok: status === "SUPPORTED",
    packages: expect.arrayContaining([{ name: "mysql2", status, version }]),
  };

  await expect(compatibility(root)).resolves.toMatchObject(expected);
  await expect(check(root, {
    env: { BOOKING_DB_URL: "configured", BOOKING_SECRET: "configured" },
  })).resolves.toMatchObject({ ok: expected.ok, missingEnvironment: [], compatibility: expected });
});

test.each([
  ["postgres", "pg", "8.22.0"],
  ["sqlite", "better-sqlite3", "13.2.0"],
])("checks the selected driver for a %s host", async (dialect, name, version) => {
  const root = await fixture({
    ...base,
    database: { ...base.database, namespace: { dialect } },
  }, [["pg", "8.22.0"], ["mysql2", "3.24.6"]]);

  const result = await compatibility(root);
  expect(result).toMatchObject({
    ok: true,
    packages: expect.arrayContaining([{ name, status: "SUPPORTED", version }]),
  });
  expect(result.packages.map((dependency) => dependency.name)).not.toContain("mysql2");
});

test("rejects mismatched installed Reserbase package versions", async () => {
  const root = await fixture();
  const olderVersion = "0.0.0";
  await writeFile(join(root, "node_modules", "@reserbase", "server", "package.json"), JSON.stringify({
    name: "@reserbase/server", version: olderVersion,
  }));
  await expect(compatibility(root)).resolves.toMatchObject({
    ok: false,
    packages: expect.arrayContaining([{ name: "@reserbase/server", version: olderVersion, status: "UNSUPPORTED" }]),
  });
});

test("reports the default OIDC provider's LTS requirement independently of Node compatibility", async () => {
  const root = await fixture();
  const warnings = process.release.lts === undefined ? ["OIDC_PROVIDER_NON_LTS"] : [];
  const node = { supported: true, warnings };
  await expect(compatibility(root)).resolves.toMatchObject({
    ok: true,
    node,
  });
  await expect(check(root, {
    env: { BOOKING_DB_FILE: "path", BOOKING_SECRET: "configured" },
  })).resolves.toMatchObject({
    ok: true,
    compatibility: { node },
  });
});

test("rejects an escaped adapter or linked configuration without reporting its content", async () => {
  const root = await fixture();
  const config = join(root, "reserbase.config.json");
  await writeFile(config, JSON.stringify({
    ...base, adapters: { ...base.adapters, database: "../secret-path.mjs" },
  }));
  await expect(loadConfig(root)).rejects.toThrow("Reserbase installation configuration is invalid.");
  await rm(config);
  await symlink(join(root, "host-database.mjs"), config);
  await expect(loadConfig(root)).rejects.toThrow("Reserbase installation configuration could not be read.");
});
