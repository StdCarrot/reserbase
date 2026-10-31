import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  STAGE_5_1_REQUIRED_BROWSER_CASE_IDS,
  STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES,
} from "../scripts/verify-stage-5.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");

const requiredReferenceTestFiles = Object.freeze([
  "test/operation-composition.test.ts",
  "test/delivery-administration.test.ts",
  "test/payment-callback-route.test.ts",
  "test/administration.test.ts",
]);

const requiredBrowserCaseIds = Object.freeze([
  "WAITLIST-PROMOTE",
  "NOTIFICATION-PUT",
  "NOTIFICATION-DISABLE",
  "WEBHOOK-CREATE",
  "WEBHOOK-READ-SECRET-SAFE",
  "WEBHOOK-INSPECT",
  "WEBHOOK-ROTATE",
  "WEBHOOK-ROTATE-SECRET-SAFE",
  "WEBHOOK-TEST",
  "WEBHOOK-DISABLE",
  "PAYMENT-RECONCILE",
  "REFUND-RECONCILE",
  "PROVIDER-STATE",
  "DEAD-LETTER-REPLAY",
  "READ-ONLY-WEBHOOK",
  "READ-ONLY-NOTIFICATION",
  "READ-ONLY-PAYMENT-FILTERED",
  "READ-ONLY-DEAD-LETTER",
]);

const requiredRunnableCases = Object.freeze({
  "apps/reference-next/test/delivery-administration.test.ts": Object.freeze([
    "composes the bounded delivery jobs reported by provider administration",
    "promotes committed waitlist work through the reference job entry point",
    "accepts a verified callback through the reference route and queues its job",
    "retries delivery provisioning after interrupted organization onboarding",
  ]),
  "apps/reference-next/test/payment-callback-route.test.ts": Object.freeze([
    "rejects an empty body before resolving the delivery runtime",
    "forwards exactly 65,536 bytes once as one isolated Uint8Array",
    "rejects an oversized valid Content-Length before reading the body",
    "cancels a chunked body immediately when byte 65,537 arrives",
    "does not consume a later chunk after the body crosses the limit",
    "maps a reader error to a stable callback error without ingress",
  ]),
  "packages/server/test/payment-saga.integration.test.ts": Object.freeze([
    "denies a correctly signed callback when the service principal has no membership",
    "denies a correctly signed callback when the service membership is inactive",
    "denies a correctly signed payment callback without current payment permission",
    "denies a correctly signed refund callback without current refund permission",
    "denies a correctly signed callback when the organization role is insufficient",
    "denies a correctly signed callback when authority belongs to another organization",
    "denies a correctly signed callback after the service membership is revoked",
    "dead-letters an accepted callback when authority is revoked before reconciliation",
  ]),
  "packages/server/test/stage-5-delivery-contracts.test.ts": Object.freeze([
    "matches independently observed authorization, audit, service, and route metadata",
    "rejects reordered, misclassified, and missing production entries",
  ]),
  "packages/admin/test/delivery-contracts.test.ts": Object.freeze([
    "observes one production administration owner for every declared operation",
  ]),
  "tests/stage-5-delivery-contract-observations.test.ts": Object.freeze([
    "matches production page ownership and renderable control metadata",
    "rejects missing, duplicated, misowned, and unrendered operations",
  ]),
});

async function source(relativePath: string) {
  return readFile(resolve(repositoryRoot, relativePath), "utf8");
}

describe("Stage 5.1 corrected exit verification", () => {
  test("binds every reference and browser acceptance surface to the gate", async () => {
    expect(STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES)
      .toEqual(requiredReferenceTestFiles);
    expect(STAGE_5_1_REQUIRED_BROWSER_CASE_IDS).toEqual(requiredBrowserCaseIds);

    const verifierSource = await source("scripts/verify-stage-5.mjs");
    expect(verifierSource).toContain(
      "...STAGE_5_1_REQUIRED_REFERENCE_TEST_FILES",
    );
    expect(verifierSource.match(/\breferenceTests\(\);/gu)).toHaveLength(2);
    expect(verifierSource).toContain(
      'run("Verify delivery administration with agent-browser", "pnpm", [',
    );
    expect(verifierSource).toContain('"test:stage-5:browser"');

    const browserSource = await source(
      "tests/stage-5-delivery-browser.browser.ts",
    );
    expect(browserSource).toContain(
      "for (const caseId of STAGE_5_1_REQUIRED_BROWSER_CASE_IDS)",
    );
    expect(browserSource).toContain(
      "await readStage5DeliveryBrowserDurableState",
    );
  });

  test("rejects absent or skipped audit regressions", async () => {
    for (const [relativePath, caseTitles] of Object.entries(
      requiredRunnableCases,
    )) {
      const testSource = await source(relativePath);
      expect(testSource).not.toMatch(
        /\b(?:describe|test|it)\.(?:skip|skipIf|todo)\b/u,
      );
      for (const caseTitle of caseTitles) {
        expect(testSource).toContain(`test(${JSON.stringify(caseTitle)}`);
      }
    }
  });

  test("keeps the positive callback case on ordinary onboarding authority", async () => {
    const testSource = await source(
      "apps/reference-next/test/delivery-administration.test.ts",
    );
    const start = testSource.indexOf(
      'test("accepts a verified callback through the reference route and queues its job"',
    );
    const end = testSource.indexOf(
      'test("retries delivery provisioning after interrupted organization onboarding"',
      start,
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const positiveCase = testSource.slice(start, end);
    const authorityInserts = positiveCase.match(
      /(?:getRepository\("ReserbasePrincipal"\)|tenancy\.memberships)\.insert\([\s\S]*?\n\s*\}\);/gu,
    ) ?? [];

    expect(authorityInserts.length).toBeGreaterThan(0);
    for (const insert of authorityInserts) {
      expect(insert).not.toContain("REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID");
    }
    expect(positiveCase).toContain(
      'referenceReserbase.operations["systemOrganization.create"]',
    );
  });
});
