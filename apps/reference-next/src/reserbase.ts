import { createNextAuthInteractionRenderer } from "@reserbase/next";

import { createReferenceReserbase } from "@reserbase/example-shared/reference";
import {
  checkReferenceDatabaseReadiness,
  checkReferenceMigrationCounts,
  getReferenceDataSource,
  initializeReferenceDataSource,
} from "./data-source.js";
import { resolveReferenceCredentialProtectionKey } from "./credential-protection-key.js";
import { resolveReferenceIdentityConfiguration } from "./public-origin.js";
import {
  resolveStage41BrowserFixture,
  seedStage41BrowserFixture,
  stage41BrowserRenderer,
} from "./stage-4-1-browser-fixture.js";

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
  const existing = globalCompositions[credentialProtectionKey];
  if (existing !== undefined) {
    return existing as Uint8Array;
  }
  const key = resolveReferenceCredentialProtectionKey(
    process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY,
  );
  globalCompositions[credentialProtectionKey] = key;
  return key;
}

function createReferenceComposition() {
  const browserFixture = resolveStage41BrowserFixture();
  return createReferenceReserbase({
    dataSource: getReferenceDataSource(),
    initializeDataSource: initializeReferenceDataSource,
    checkReadiness: checkReferenceDatabaseReadiness,
    migrationDiagnostics: { dialect: "sqlite", check: checkReferenceMigrationCounts },
    operationalProbeToken: process.env.RESERBASE_OPERATIONAL_PROBE_TOKEN,
    identityConfiguration: resolveReferenceIdentityConfiguration(),
    credentialProtectionKey: getCredentialProtectionKey(),
    renderer: stage41BrowserRenderer(createNextAuthInteractionRenderer(), browserFixture),
    async prepareIdentity(dataSource, identity) {
      await seedStage41BrowserFixture({ dataSource, identity, fixture: browserFixture });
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
