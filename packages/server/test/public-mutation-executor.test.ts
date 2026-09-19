import {
  createApplicationResult,
  createOrganizationOperationScope,
  requireOrganizationContext,
  type ApplicationResult,
  type IdempotencyClaim,
  type OperationScope,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import {
  createPublicMutationExecutor,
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
    "apiCredential.create",
    "applicationPassword.create",
  ])("rejects a one-time secret before persistence for %s", async (
    operationId,
  ) => {
    const service = idempotency();
    const executor = createPublicMutationExecutor({ idempotency: service });
    const oneTimeSecret = "one-time-secret-marker";

    await expect(executor.execute(scope(), {
      operationId,
      idempotencyKey: "credential-create-key",
      requestValue: { label: "Device" },
      run: async () => ({
        category: "CREATED",
        payload: {
          credential: { credentialId: "credential-a" },
          secret: oneTimeSecret,
        },
      }),
    })).rejects.toThrow("contains a sensitive key");
    expect(service.complete).not.toHaveBeenCalled();
    expect(JSON.stringify(
      (service.complete as ReturnType<typeof vi.fn>).mock.calls,
    )).not.toContain(oneTimeSecret);
  });
});
