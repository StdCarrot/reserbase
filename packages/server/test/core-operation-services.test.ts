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
  createOneTimeSecretIssuance,
  type CoreOperationServices,
  type OneTimeSecretIssuance,
  type PublicOperationHandler,
} from "../src/index.js";

function handler(): PublicOperationHandler {
  return vi.fn(async () => createApplicationResult({
    category: "VALUE",
    payload: null,
  }));
}

function issuanceHandler(): PublicOperationHandler<OneTimeSecretIssuance> {
  return vi.fn(async () => createOneTimeSecretIssuance({
    resource: Object.freeze({
      clientId: "fixture-client",
      clientType: "CONFIDENTIAL",
    }),
    secret: "fixture-client-secret",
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
        confirmHold: handler(),
        complete: handler(), markNoShow: handler(),
      },
      bookingSeries: {
        read: handler(), create: handler(), editOccurrence: handler(),
        splitForward: handler(), editWhole: handler(),
      },
      waitlist: {
        join: handler(), readOwn: handler(), leave: handler(), accept: handler(), listManaged: handler(),
        promote: handler(),
      },
      webhookSubscription: {
        create: issuanceHandler(), read: handler(), update: handler(),
        disable: handler(), rotate: issuanceHandler(), test: handler(),
        inspect: handler(),
      },
      paymentIntent: { create: handler(), cancel: handler(), reconcile: handler() },
      refundIntent: { createFull: handler(), createPartial: handler(), reconcile: handler() },
      notificationTemplate: {
        list: handler(), read: handler(), put: handler(), disable: handler(),
      },
      providerState: { list: handler() },
      deadLetter: { list: handler(), read: handler(), replay: handler() },
      audit: { list: handler(), read: handler() },
      user: { list: handler(), create: handler() },
      authSession: { list: handler(), revoke: handler() },
      multiFactor: { read: handler(), reset: handler() },
      oauthClient: {
        list: handler(), create: issuanceHandler(), revoke: handler(),
      },
      signingKey: {
        list: handler(), rotate: handler(), revoke: handler(),
      },
      externalIdentity: {
        list: handler(), link: handler(), revoke: handler(),
      },
      apiCredential: {
        list: handler(), create: issuanceHandler(), revoke: handler(),
      },
      applicationPassword: {
        list: handler(), create: issuanceHandler(), revoke: handler(),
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
    ]))) as unknown as ReturnType<typeof createCoreOperationServices>;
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
    ]))) as unknown as ReturnType<typeof createCoreOperationServices>;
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

  test("enforces each catalog result policy after authorization", async () => {
    const authorization = {
      async authorize() {
        return createSystemOperationScope({
          principal: { kind: "principal" as const, principalId: "principal-1" },
          requestId: "request-1",
        });
      },
    };
    const context = Object.freeze({
      principal: Object.freeze({
        kind: "principal" as const,
        principalId: "principal-1",
      }),
      locale: "en",
      timeZone: "UTC",
      permissions: Object.freeze([]),
      requestId: "request-1",
    });
    const issuance = createOneTimeSecretIssuance({
      resource: Object.freeze({
        clientId: "service-client",
        clientType: "CONFIDENTIAL",
      }),
      secret: "raw-client-secret",
    });
    const valid = Object.freeze(Object.fromEntries(
      CORE_OPERATION_IDS.map((operationId) => [
        operationId,
        operationId === "oauthClient.create"
          ? vi.fn(async () => issuance)
          : handler(),
      ]),
    )) as unknown as CoreOperationServices;
    const services = createAuthorizedCoreOperationServices({
      authorization,
      services: valid,
    });

    await expect(services["oauthClient.create"]({
      context,
      target: {},
    })).resolves.toBe(issuance);

    const issuanceFromApplication = Object.freeze({
      ...valid,
      "organization.read": vi.fn(async () => issuance),
    }) as unknown as CoreOperationServices;
    await expect(createAuthorizedCoreOperationServices({
      authorization,
      services: issuanceFromApplication,
    })["organization.read"]({
      context,
      target: {},
    })).rejects.toThrow(/APPLICATION result policy/i);

    const applicationFromIssuance = Object.freeze({
      ...valid,
      "oauthClient.create": handler(),
    }) as unknown as CoreOperationServices;
    await expect(createAuthorizedCoreOperationServices({
      authorization,
      services: applicationFromIssuance,
    })["oauthClient.create"]({
      context,
      target: {},
    })).rejects.toThrow(/ONE_TIME_SECRET result policy/i);
  });
});
