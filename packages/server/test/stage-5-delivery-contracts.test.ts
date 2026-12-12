import {
  assertStage5ServerDeliveryContracts,
  type Stage5ServerDeliveryOperationObservation,
} from "@reserbase/testing";
import { describe, expect, test } from "vitest";

import {
  CORE_DELIVERY_OPERATION_CATALOG,
  CORE_OPERATION_IDS,
  CORE_ROUTES,
  createCoreOperationServices,
  type CoreOperationServiceFamilies,
} from "../src/index.js";

function operationServices() {
  const families: Record<string, Record<string, () => Promise<never>>> = {};
  for (const operationId of CORE_OPERATION_IDS) {
    const separator = operationId.indexOf(".");
    const family = operationId.slice(0, separator);
    const method = operationId.slice(separator + 1);
    families[family] ??= {};
    families[family]![method] = async () => {
      throw new Error("Contract-only operation handler must not execute.");
    };
  }
  return createCoreOperationServices(
    families as unknown as CoreOperationServiceFamilies,
  );
}

describe("Stage 5 public delivery registry", () => {
  function observations(): readonly Stage5ServerDeliveryOperationObservation[] {
    const routes = new Map<string, Array<Readonly<{
      method: string;
      path: string;
    }>>>();
    for (const { operationId, method, path } of CORE_ROUTES) {
      const entries = routes.get(operationId) ?? [];
      entries.push(Object.freeze({ method, path }));
      routes.set(operationId, entries);
    }
    const services = operationServices();
    return Object.freeze(CORE_DELIVERY_OPERATION_CATALOG
      .map((definition) => Object.freeze({
        operationId: definition.operationId,
        permissionAlternatives: Object.freeze(
          definition.authorization.alternatives.map(({ permissionIds }) => (
            Object.freeze([...permissionIds].sort())
          )),
        ),
        idempotency: definition.resultPolicy === "ONE_TIME_SECRET"
          ? "UNSUPPORTED"
          : !definition.mutation
            ? "NOT_APPLICABLE"
            : definition.idempotencyRequired
              ? "REQUIRED"
              : "OPTIONAL",
        scope: definition.organizationContextRequired
          ? "ORGANIZATION" as const
          : "UNSCOPED" as const,
        audit: definition.mutation
          ? "AUDITED_MUTATION" as const
          : "READ_ONLY" as const,
        serviceEntry: Object.hasOwn(services, definition.operationId),
        routeEntries: Object.freeze(routes.get(definition.operationId) ?? []),
      })));
  }

  test("matches independently observed authorization, audit, service, and route metadata", () => {
    expect(assertStage5ServerDeliveryContracts(observations())).toBe(true);
  });

  test("rejects reordered, misclassified, and missing production entries", () => {
    const actual = observations();
    expect(() => assertStage5ServerDeliveryContracts([
      actual[1]!,
      actual[0]!,
      ...actual.slice(2),
    ])).toThrow(
      "Stage 5 server delivery operation registry is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts([
      actual[0]!,
      ...actual.slice(0, -1),
    ])).toThrow(
      "Stage 5 server delivery operation registry is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "waitlist.readOwn"
        ? { ...entry, permissionAlternatives: [["reserbase.waitlist.manage"]] }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation waitlist.readOwn is incomplete.",
    );
    for (const operationId of ["paymentIntent.create", "paymentIntent.cancel"]) {
      for (const permissionAlternatives of [
        [["reserbase.payment.create"]],
        [["reserbase.payment.manage"]],
        [["reserbase.payment.create", "reserbase.payment.manage"]],
      ]) {
        expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
          entry.operationId === operationId ? { ...entry, permissionAlternatives } : entry
        )))).toThrow(`Stage 5 server delivery operation ${operationId} is incomplete.`);
      }
    }
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "providerState.list"
        ? { ...entry, scope: "UNSCOPED" }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation providerState.list is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "waitlist.join"
        ? { ...entry, audit: "READ_ONLY" }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation waitlist.join is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "webhookSubscription.read"
        ? { ...entry, routeEntries: [] }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation webhookSubscription.read is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "deadLetter.replay"
        ? {
            ...entry,
            routeEntries: [{ method: "POST", path: "/dead-letters/replay" }],
          }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation deadLetter.replay is incomplete.",
    );
    expect(() => assertStage5ServerDeliveryContracts(actual.map((entry) => (
      entry.operationId === "paymentIntent.create"
        ? { ...entry, serviceEntry: false }
        : entry
    )))).toThrow(
      "Stage 5 server delivery operation paymentIntent.create is incomplete.",
    );
  });
});
