import { createNextAuthInteractionRenderer } from "@reserbase/next";

import { createReferenceReserbase } from "@reserbase/example-shared/reference";
import {
  checkReferenceDatabaseReadiness,
  checkReferenceMigrationCounts,
  getReferenceDataSource,
  initializeReferenceDataSource,
} from "./data-source.js";
import { resolveReferenceStorageKey } from "./credential-protection-key.js";
import { resolveReferenceIdentityConfiguration } from "./public-origin.js";

const referenceReserbaseKey = Symbol.for(
  "@reserbase/reference-next/composition/0.0.0",
);
const credentialProtectionKey = Symbol.for(
  "@reserbase/reference-next/credential-protection-key/0.0.0",
);
const globalCompositions = globalThis as typeof globalThis & {
  [key: symbol]: unknown;
};

function getCredentialProtectionKey() {
  const configured = process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY;
  const source = getReferenceDataSource().options;
  if (source.type !== "better-sqlite3") throw new TypeError("Unexpected reference database driver.");
  const existing = globalCompositions[credentialProtectionKey];
  if (existing !== undefined) {
    return existing as Uint8Array;
  }
  const key = resolveReferenceStorageKey(source.database, configured);
  globalCompositions[credentialProtectionKey] = key;
  return key;
}

function createReferenceComposition() {
  const renderer = createNextAuthInteractionRenderer();
  const testFixture = process.env.RESERBASE_REFERENCE_FIXTURE_BUILD === "1"
    ? () => import("./stage-4-1-browser-fixture.js") : undefined;
  return createReferenceReserbase({
    dataSource: getReferenceDataSource(),
    initializeDataSource: initializeReferenceDataSource,
    checkReadiness: checkReferenceDatabaseReadiness,
    migrationDiagnostics: { dialect: "sqlite", check: checkReferenceMigrationCounts },
    operationalProbeToken: process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN,
    identityConfiguration: resolveReferenceIdentityConfiguration(),
    credentialProtectionKey: getCredentialProtectionKey(),
    renderer: testFixture === undefined ? renderer : {
      async render(view) {
        const fixture = await testFixture();
        return fixture.stage41BrowserRenderer(renderer, fixture.resolveStage41BrowserFixture()).render(view);
      },
    },
    async prepareIdentity(dataSource, identity) {
      if (testFixture === undefined) return;
      const fixture = await testFixture();
      await fixture.seedStage41BrowserFixture({ dataSource, identity, fixture: fixture.resolveStage41BrowserFixture() });
    },
  });
}

export const referenceReserbase = (
  globalCompositions[referenceReserbaseKey] ??= createReferenceComposition()
) as ReturnType<typeof createReferenceReserbase>;

export const coreReserbase = referenceReserbase.core;
export const referenceServerReserbase = referenceReserbase.server;
export const referenceNextReserbase = referenceReserbase.next;
export const referenceProxy = referenceReserbase.proxy;
