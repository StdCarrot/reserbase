import {
  StableError,
  createApplicationResult,
  createOrganizationOperationScope,
  createSystemOperationScope,
  requireOrganizationContext,
  requireTrustedOrganizationId,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  CORE_OPERATION_IDS,
  createAuthorizedCoreOperationServices,
  createCoreOperationServices,
  type PublicOperationHandler,
} from "../src/index.js";

function handler(): PublicOperationHandler {
  return vi.fn(async () => createApplicationResult({
    category: "VALUE",
    payload: null,
  }));
}

describe("core operation services", () => {
  test("registers exactly one concrete handler for every core operation", () => {
    const services = createCoreOperationServices({
      systemOrganization: {
        list: handler(), read: handler(), create: handler(),
        update: handler(), deactivate: handler(),
      },
      organization: { read: handler(), update: handler() },
      scope: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        move: handler(), deactivate: handler(),
      },
      membership: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      resource: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      resourcePool: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      service: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      serviceOffering: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      policy: {
        readResolved: handler(), putOverride: handler(), removeOverride: handler(),
      },
      schedule: { read: handler(), replace: handler() },
      availability: { read: handler() },
      occurrence: {
        list: handler(), read: handler(), create: handler(), update: handler(),
        deactivate: handler(),
      },
      booking: {
        list: handler(), read: handler(), create: handler(), approve: handler(),
        reject: handler(), assign: handler(), reassign: handler(),
        reschedule: handler(), changePartySize: handler(), cancel: handler(),
        complete: handler(), markNoShow: handler(),
      },
      bookingSeries: {
        read: handler(), create: handler(), editOccurrence: handler(),
        splitForward: handler(), editWhole: handler(),
      },
      waitlist: {
        join: handler(), readOwn: handler(), leave: handler(), listManaged: handler(),
      },
      audit: { list: handler(), read: handler() },
      user: { list: handler(), create: handler() },
      authSession: { list: handler(), revoke: handler() },
      multiFactor: { read: handler(), reset: handler() },
      oauthClient: {
        list: handler(), create: handler(), revoke: handler(),
      },
      signingKey: {
        list: handler(), rotate: handler(), revoke: handler(),
      },
      externalIdentity: {
        list: handler(), link: handler(), revoke: handler(),
      },
      apiCredential: {
        list: handler(), create: handler(), revoke: handler(),
      },
      applicationPassword: {
        list: handler(), create: handler(), revoke: handler(),
      },
    });

    expect(Object.keys(services)).toEqual(CORE_OPERATION_IDS);
    expect(new Set(Object.values(services)).size).toBe(CORE_OPERATION_IDS.length);
    expect(Object.isFrozen(services)).toBe(true);
  });

  test("rejects a placeholder or incomplete family", () => {
    expect(() => createCoreOperationServices({
      systemOrganization: { list: handler() },
    } as never)).toThrow(TypeError);
  });

  test("authorizes every invocation before entering its concrete service", async () => {
    const order: string[] = [];
    const organizationHandler = vi.fn(async (context: unknown, value: unknown) => {
      order.push("service");
      expect(requireTrustedOrganizationId(context as never)).toBe("organization-1");
      return createApplicationResult({ category: "VALUE", payload: value });
    });
    const raw = Object.freeze(Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => [
      operationId,
      operationId === "organization.read" ? organizationHandler : handler(),
    ]))) as ReturnType<typeof createCoreOperationServices>;
    const context = Object.freeze({
      principal: Object.freeze({ kind: "principal" as const, principalId: "principal-1" }),
      organizationId: "organization-1",
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "request-1",
    });
    const authorized = createAuthorizedCoreOperationServices({
      authorization: {
        async authorize(suppliedContext, definition) {
          order.push("authorize");
          expect(suppliedContext).toBe(context);
          expect(definition.operationId).toBe("organization.read");
          return createOrganizationOperationScope(
            requireOrganizationContext(suppliedContext),
          );
        },
      },
      services: raw,
    });

    await expect(authorized["organization.read"]({
      context,
      target: {},
      arguments: ["value"],
    })).resolves.toMatchObject({ category: "VALUE", payload: "value" });
    expect(order).toEqual(["authorize", "service"]);
    expect(organizationHandler).toHaveBeenCalledTimes(1);
    expect(Object.keys(authorized)).toEqual(CORE_OPERATION_IDS);
    expect(Object.isFrozen(authorized)).toBe(true);
  });

  test("passes branded system scope and does not call a service after denial", async () => {
    const systemHandler = vi.fn(async (_scope: unknown) => createApplicationResult({
      category: "VALUE",
      payload: null,
    }));
    const raw = Object.freeze(Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => [
      operationId,
      operationId === "systemOrganization.list" ? systemHandler : handler(),
    ]))) as ReturnType<typeof createCoreOperationServices>;
    const context = Object.freeze({
      principal: Object.freeze({ kind: "principal" as const, principalId: "principal-1" }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "request-1",
    });
    let allowed = true;
    const services = createAuthorizedCoreOperationServices({
      authorization: {
        async authorize() {
          if (!allowed) {
            throw new StableError("AUTHORIZATION_DENIED", "Denied.");
          }
          return createSystemOperationScope({
            principal: { kind: "principal", principalId: "principal-1" },
            requestId: "request-1",
          });
        },
      },
      services: raw,
    });

    await services["systemOrganization.list"]({ context, target: {} });
    expect(systemHandler).toHaveBeenCalledOnce();
    expect(systemHandler.mock.calls[0]?.[0]).toMatchObject({ kind: "SYSTEM" });

    allowed = false;
    await expect(services["systemOrganization.list"]({
      context,
      target: {},
    })).rejects.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    expect(systemHandler).toHaveBeenCalledOnce();
  });
});
