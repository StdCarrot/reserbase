import { createDefaultIdentityService } from "@reserbase/auth";
import { createInstallationDataSource, resolveInstallationConfig } from "@reserbase/cli/runtime";
import installation from "../reserbase.config.json" with { type: "json" };

export const config = resolveInstallationConfig(installation);
export const organizationId = "demo-organization";
export const principalId = "demo-customer";
export const offeringId = "demo-tour";
export const occurrenceId = "demo-occurrence";
export const permissionIds = ["reserbase.catalog.read", "reserbase.booking.create"];
export const sessionCookieName = "__Host-reserbase_session";

export function createDataSource() {
  if (process.env.RESERBASE_DATABASE_PATH === ":memory:") {
    throw new Error("Choose a local SQLite file so migration, seed and Next share persisted data.");
  }
  return createInstallationDataSource(config);
}

const runtimeDatabaseKey = Symbol.for("reserbase.booking-demo.database");

export function runtimeDataSource() {
  const state = globalThis[runtimeDatabaseKey] ??= { source: createDataSource() };
  return state.source;
}

export function initializeDataSource() {
  const source = runtimeDataSource();
  if (source.isInitialized) return Promise.resolve(source);
  const state = globalThis[runtimeDatabaseKey];
  state.initialization ??= source.initialize().finally(() => { state.initialization = undefined; });
  return state.initialization;
}

export function createIdentity(dataSource) {
  const encoded = process.env.RESERBASE_DEMO_KEY ?? "";
  const key = Buffer.from(encoded, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== encoded) {
    throw new Error("Set RESERBASE_DEMO_KEY to 32 random bytes encoded as base64url.");
  }
  return createDefaultIdentityService({ dataSource, credentialProtectionKey: key });
}

export function demoPassword() {
  const password = process.env.RESERBASE_DEMO_PASSWORD;
  if (typeof password !== "string" || password.length < 12) {
    throw new Error("Set RESERBASE_DEMO_PASSWORD to a local password of at least 12 characters.");
  }
  return password;
}

export function demoOrigin() {
  const origin = process.env.RESERBASE_DEMO_ORIGIN;
  const url = URL.parse(origin ?? "");
  if (url?.origin !== origin || url?.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
    throw new Error("Set RESERBASE_DEMO_ORIGIN to http://127.0.0.1:<port>.");
  }
  return origin;
}
