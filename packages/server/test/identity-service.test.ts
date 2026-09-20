import {
  createApplicationResult,
  createPublicCursorQuery,
  createSystemOperationScope,
} from "@reserbase/core";
import { describe, expect, test, vi } from "vitest";

import { createIdentityOperationServices } from "../src/index.js";

const scope = createSystemOperationScope({
  principal: { kind: "principal", principalId: "system-admin" },
  requestId: "identity-management-request",
});

describe("identity operation services", () => {
  test("exposes safe user, session, and MFA metadata through system-scoped operations", async () => {
    const rawSessionSecret = "raw-session-secret-that-must-not-escape";
    const identity = {
      listUsers: vi.fn(async () => [{
        kind: "principal",
        principalId: "principal-1",
      }]),
      createUser: vi.fn(async ({ principalId }: { principalId: string }) => ({
        kind: "principal",
        principalId,
      })),
      listSessions: vi.fn<() => Promise<unknown>>(async () => [{
        principalId: "principal-1",
        sessionId: "session-1",
        revokedAt: null,
      }]),
      revokeSession: vi.fn(async () => {}),
      readMultiFactor: vi.fn(async ({ principalId }: {
        principalId: string;
      }) => ({
        principalId,
        recoveryCodesRemaining: 4,
        totpEnabled: true,
      })),
      resetMultiFactor: vi.fn(async () => {}),
    };
    const audit = { append: vi.fn(async () => ({ auditEntryId: "audit-1" })) };
    const mutationExecutor = {
      execute: vi.fn(async (_scope, execution) => (
        createApplicationResult(await execution.run())
      )),
    };
    const services = createIdentityOperationServices({
      audit: audit as never,
      identity,
      mutationExecutor,
    });

    await expect(services.user.list(
      scope,
      createPublicCursorQuery({ limit: 25 }),
    )).resolves.toMatchObject({
      category: "VALUE",
      payload: {
        items: [{ principalId: "principal-1" }],
        nextCursor: null,
      },
    });
    await expect(services.user.create(scope, {
      idempotencyKey: "create-user-1",
      principalId: "principal-2",
    })).resolves.toMatchObject({
      category: "CREATED",
      payload: { principalId: "principal-2" },
    });
    await expect(services.authSession.list(
      scope,
      createPublicCursorQuery({ limit: 25 }),
    )).resolves.toMatchObject({
      payload: { items: [{ sessionId: "session-1" }] },
    });
    identity.listSessions.mockResolvedValueOnce([{
      principalId: "principal-1",
      sessionId: "session-1",
      sessionToken: rawSessionSecret,
      revokedAt: null,
    }]);
    await expect(services.authSession.list(
      scope,
      createPublicCursorQuery({ limit: 25 }),
    )).rejects.toThrow("sensitive key");
    await services.authSession.revoke(scope, {
      idempotencyKey: "revoke-session-1",
      sessionId: "session-1",
    });
    await expect(services.multiFactor.read(
      scope,
      "principal-1",
    )).resolves.toMatchObject({
      payload: {
        principalId: "principal-1",
        recoveryCodesRemaining: 4,
        totpEnabled: true,
      },
    });
    await services.multiFactor.reset(scope, {
      idempotencyKey: "reset-mfa-1",
      principalId: "principal-1",
    });

    expect(identity.revokeSession).toHaveBeenCalledWith({
      sessionId: "session-1",
    });
    expect(identity.resetMultiFactor).toHaveBeenCalledWith({
      principalId: "principal-1",
    });
    expect(mutationExecutor.execute).toHaveBeenCalledTimes(3);
    expect(audit.append).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(audit.append.mock.calls)).not.toContain(
      rawSessionSecret,
    );
  });
});
