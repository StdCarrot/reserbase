import {
  StableError,
  createApplicationResult,
  createOrganizationOperationScope,
  createStoredIdempotencyFailure,
  requireOrganizationContext,
  type ApplicationResult,
  type IdempotencyClaim,
  type OperationScope,
} from "@reserbase/core";
import { describe, expect, expectTypeOf, test, vi } from "vitest";

import {
  createOneTimeSecretIssuance,
  createPublicMutationExecutor,
  runPublicMutationTransaction,
  type IdempotencyService,
} from "../src/index.js";

function scope() {
  return createOrganizationOperationScope(requireOrganizationContext({
    organizationId: "organization-a",
    principal: { kind: "principal", principalId: "principal-a" },
    permissions: [],
    requestId: "request-a",
  } as never));
}

function idempotency(overrides: Partial<IdempotencyService> = {}) {
  return Object.freeze<IdempotencyService>({
    claim: vi.fn(async (): Promise<IdempotencyClaim> => ({
      state: "STARTED",
      claimId: "claim-a",
    })),
    complete: vi.fn(async (
      _scope: OperationScope,
      _claimId: string,
      outcome,
    ) => createApplicationResult(outcome)),
    fail: vi.fn(async (_scope, _claimId, error) => (
      createStoredIdempotencyFailure({
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      })
    )),
    ...overrides,
  });
}

describe("public mutation executor", () => {
  test("requires keys only for the catalog-owned required set", async () => {
    const executor = createPublicMutationExecutor({ idempotency: idempotency() });
    const run = vi.fn(async (): Promise<ApplicationResult> => (
      createApplicationResult({ category: "CREATED", payload: { id: "one" } })
    ));

    await expect(executor.execute(scope(), {
      operationId: "booking.create",
      idempotencyKey: undefined,
      requestValue: { id: "one" },
      run,
    })).rejects.toThrow("booking.create requires an idempotency key");
    expect(run).not.toHaveBeenCalled();

    await expect(executor.execute(scope(), {
      operationId: "booking.complete",
      idempotencyKey: undefined,
      requestValue: { id: "one" },
      run,
    })).resolves.toEqual({ category: "CREATED", payload: { id: "one" } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("replays before mutation and completes keyed optional mutations", async () => {
    const replay = createApplicationResult({
      category: "VALUE",
      payload: { id: "replayed" },
    });
    const replayService = idempotency({
      claim: vi.fn(async (): Promise<IdempotencyClaim> => ({
        state: "REPLAY",
        outcome: replay,
      })),
    });
    const run = vi.fn(async () => createApplicationResult({
      category: "VALUE",
      payload: { id: "mutated" },
    }));

    await expect(createPublicMutationExecutor({ idempotency: replayService })
      .execute(scope(), {
        operationId: "organization.update",
        idempotencyKey: "key-a",
        requestValue: { id: "one" },
        run,
      })).resolves.toEqual(replay);
    expect(run).not.toHaveBeenCalled();

    const service = idempotency();
    await expect(createPublicMutationExecutor({ idempotency: service })
      .execute(scope(), {
        operationId: "organization.update",
        idempotencyKey: "key-b",
        requestValue: { id: "two" },
        run,
      })).resolves.toEqual({ category: "VALUE", payload: { id: "mutated" } });
    expect(service.complete).toHaveBeenCalledTimes(1);
  });

  test.each([
    "oauthClient.create",
    "apiCredential.create",
    "applicationPassword.create",
  ])("does not execute one-time issuance through idempotency for %s", async (
    operationId,
  ) => {
    const service = idempotency();
    const executor = createPublicMutationExecutor({ idempotency: service });
    const run = vi.fn(async () => ({
      category: "CREATED" as const,
      payload: { id: "must-not-run" },
    }));

    await expect(executor.execute(scope(), {
      operationId,
      idempotencyKey: "credential-create-key",
      requestValue: { label: "Device" },
      run,
    })).rejects.toThrow(/ordinary public mutation/i);
    expect(run).not.toHaveBeenCalled();
    expect(service.claim).not.toHaveBeenCalled();
    expect(service.complete).not.toHaveBeenCalled();
  });

  test("completes only explicitly declared terminal stable errors", async () => {
    const service = idempotency();
    const executor = createPublicMutationExecutor({ idempotency: service });
    const missing = new StableError(
      "SYSTEM_RECORD_NOT_FOUND",
      "The system record was not found.",
    );

    await expect(executor.execute(scope(), {
      operationId: "oauthClient.revoke",
      idempotencyKey: "missing-client",
      requestValue: { clientId: "missing-client" },
      terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
      async run() { throw missing; },
    })).rejects.toMatchObject({
      code: "SYSTEM_RECORD_NOT_FOUND",
      message: "The system record was not found.",
    });
    expect(service.fail).toHaveBeenCalledOnce();

    const transient = new StableError(
      "IDEMPOTENCY_IN_PROGRESS",
      "The operation is still in progress.",
    );
    await expect(executor.execute(scope(), {
      operationId: "oauthClient.revoke",
      idempotencyKey: "transient-client",
      requestValue: { clientId: "transient-client" },
      terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
      async run() { throw transient; },
    })).rejects.toBe(transient);
    await expect(executor.execute(scope(), {
      operationId: "oauthClient.revoke",
      idempotencyKey: "unexpected-client",
      requestValue: { clientId: "unexpected-client" },
      terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
      async run() { throw new Error("temporary adapter failure"); },
    })).rejects.toThrow("temporary adapter failure");
    expect(service.fail).toHaveBeenCalledOnce();
  });

  test("releases an exact pending claim when a pre-write check fails", async () => {
    const abandon = vi.fn(async () => {});
    const service = idempotency({ abandon });
    const actor = scope();
    const run = vi.fn(async () => ({ category: "EMPTY" as const, payload: null }));
    const failure = new StableError("VALIDATION_FAILED", "The planned change is unavailable.");
    await expect(createPublicMutationExecutor({ idempotency: service }).execute(actor, {
      operationId: "organization.update",
      idempotencyKey: "validated-command",
      requestValue: { id: "one" },
      async beforeRun() { throw failure; },
      run,
    })).rejects.toBe(failure);
    expect(abandon).toHaveBeenCalledWith(actor, "claim-a");
    expect(run).not.toHaveBeenCalled();
    expect(service.complete).not.toHaveBeenCalled();
  });

  test("commits a terminal no-mutation receipt before returning the stable error", async () => {
    const service = idempotency();
    const executor = createPublicMutationExecutor({ idempotency: service });
    const commit = vi.fn();
    await expect(runPublicMutationTransaction(
      async (run) => {
        const outcome = await run(executor);
        commit();
        return outcome;
      },
      (boundExecutor: typeof executor) => boundExecutor.execute(scope(), {
        operationId: "oauthClient.revoke",
        idempotencyKey: "missing-client",
        requestValue: { clientId: "missing" },
        terminalErrorCodes: ["SYSTEM_RECORD_NOT_FOUND"],
        async run() { throw new StableError("SYSTEM_RECORD_NOT_FOUND", "The client was not found."); },
      }),
    )).rejects.toMatchObject({ code: "SYSTEM_RECORD_NOT_FOUND" });
    expect(service.fail).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });

  test.each([
    ["undeclared", ["NOT_A_CATALOG_ERROR"]],
    ["duplicate", ["SYSTEM_RECORD_NOT_FOUND", "SYSTEM_RECORD_NOT_FOUND"]],
    ["oversized", Array.from({ length: 17 }, () => "SYSTEM_RECORD_NOT_FOUND")],
  ])("rejects %s terminal error declarations before mutation", async (
    _label,
    terminalErrorCodes,
  ) => {
    const service = idempotency();
    const run = vi.fn(async () => ({ category: "EMPTY" as const, payload: null }));
    await expect(createPublicMutationExecutor({ idempotency: service }).execute(
      scope(),
      {
        operationId: "oauthClient.revoke",
        idempotencyKey: "invalid-terminal-errors",
        requestValue: { clientId: "client-one" },
        terminalErrorCodes,
        run,
      },
    )).rejects.toThrow(/terminal error codes are invalid/i);
    expect(run).not.toHaveBeenCalled();
    expect(service.claim).not.toHaveBeenCalled();
  });
});

describe("one-time secret issuance results", () => {
  test("creates an exact branded immutable envelope outside ApplicationResult", () => {
    const resource = Object.freeze({
      credentialId: "credential-one",
      scopes: Object.freeze(["booking:read"]),
    });
    const issuance = createOneTimeSecretIssuance({
      resource,
      secret: "raw-secret-marker",
    });

    expectTypeOf(issuance.resource.credentialId).toMatchTypeOf<string>();
    expectTypeOf(issuance.resource.scopes).toMatchTypeOf<readonly string[]>();
    expectTypeOf(issuance.secret).toEqualTypeOf<string | null>();
    expect(issuance).toEqual({
      resource: {
        credentialId: "credential-one",
        scopes: ["booking:read"],
      },
      secret: "raw-secret-marker",
    });
    expect(Object.keys(issuance)).toEqual(["resource", "secret"]);
    expect(Object.isFrozen(issuance)).toBe(true);
    expect(Object.isFrozen(issuance.resource)).toBe(true);
    expect(Object.isFrozen(issuance.resource.scopes)).toBe(true);
    expect(() => createApplicationResult({
      category: "CREATED",
      payload: issuance,
    })).toThrow(TypeError);
  });

  test("permits a null secret only for immutable public OAuth metadata", () => {
    expect(createOneTimeSecretIssuance({
      resource: Object.freeze({
        clientId: "browser-client",
        clientType: "PUBLIC",
      }),
      secret: null,
    })).toEqual({
      resource: {
        clientId: "browser-client",
        clientType: "PUBLIC",
      },
      secret: null,
    });

    expect(() => createOneTimeSecretIssuance({
      resource: Object.freeze({ credentialId: "credential-one" }),
      secret: null,
    })).toThrow(/public OAuth client/i);
    expect(() => createOneTimeSecretIssuance({
      resource: Object.freeze({
        clientId: "service-client",
        clientType: "CONFIDENTIAL",
      }),
      secret: null,
    })).toThrow(/public OAuth client/i);
  });

  test.each([
    {},
    { resource: Object.freeze({ credentialId: "credential-one" }) },
    {
      resource: Object.freeze({ credentialId: "credential-one" }),
      secret: "raw-secret",
      extra: true,
    },
    {
      resource: { credentialId: "credential-one" },
      secret: "raw-secret",
    },
    {
      resource: Object.freeze({
        credentialId: "credential-one",
        scopes: ["booking:read"],
      }),
      secret: "raw-secret",
    },
    {
      resource: Object.freeze({
        credentialId: "credential-one",
        secretHint: "not-public-metadata",
      }),
      secret: "raw-secret",
    },
    {
      resource: Object.freeze({ credentialId: "credential-one" }),
      secret: "",
    },
    {
      resource: Object.freeze({ credentialId: "credential-one" }),
      secret: " ".repeat(2),
    },
    {
      resource: Object.freeze({ credentialId: "credential-one" }),
      secret: "x".repeat(4_097),
    },
  ])("rejects invalid one-time secret issuance input %#", (input) => {
    expect(() => createOneTimeSecretIssuance(input as never)).toThrow(TypeError);
  });

  test("rejects proxied and unsafe issuance metadata", () => {
    expect(() => createOneTimeSecretIssuance({
      resource: new Proxy(
        Object.freeze({ credentialId: "credential-one" }),
        {},
      ),
      secret: "raw-secret",
    })).toThrow(/Proxy/i);
    expect(() => createOneTimeSecretIssuance({
      resource: Object.freeze(Object.defineProperty(
        { credentialId: "credential-one" },
        "displayName",
        { enumerable: true, get: () => "unsafe" },
      )),
      secret: "raw-secret",
    })).toThrow(/data properties/i);
  });

  test.each([
    "passwordHash",
    "accessTokenHint",
    "privateKeyId",
    "secretaryToken",
  ])("rejects secret-bearing resource key %s at any depth", (key) => {
    expect(() => createOneTimeSecretIssuance({
      resource: Object.freeze({
        credentialId: "credential-one",
        nested: Object.freeze({ [key]: "not-public-metadata" }),
      }),
      secret: "raw-secret",
    })).toThrow(/sensitive key/i);
  });

  test("accepts bounded immutable JSON metadata and rejects unbounded metadata", () => {
    expect(createOneTimeSecretIssuance({
      resource: Object.freeze({
        credentialId: "credential-one",
        metadata: Object.freeze({
          labels: Object.freeze(["automation", "production"]),
        }),
      }),
      secret: "raw-secret",
    })).toMatchObject({
      resource: {
        metadata: { labels: ["automation", "production"] },
      },
    });

    let nested: Readonly<Record<string, unknown>> = Object.freeze({
      value: "bounded-leaf",
    });
    for (let index = 0; index < 40; index += 1) {
      nested = Object.freeze({ nested });
    }
    expect(() => createOneTimeSecretIssuance({
      resource: nested as never,
      secret: "raw-secret",
    })).toThrow(/deep/i);
    expect(() => createOneTimeSecretIssuance({
      resource: Object.freeze(Object.fromEntries(Array.from(
        { length: 367 },
        (_, index) => [`field${index}`, index],
      ))) as never,
      secret: "raw-secret",
    })).toThrow(/oversized/i);
  });
});
