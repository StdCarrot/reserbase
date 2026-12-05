import { describe, expect, test } from "vitest";

import { createReferenceWebhookSecretStore } from "../src/webhook-secret-store.js";
import { resolveReferenceStorageKey } from "../src/credential-protection-key.js";
import { createReferencePaymentWebhookSecret } from "../src/delivery-runtime.js";

describe("reference webhook secret store", () => {
  test("keeps a restart-safe encrypted envelope and enforces scope and key", async () => {
    const database = "reference.sqlite";
    const configured = Buffer.alloc(32, 7).toString("base64url");
    expect(() => resolveReferenceStorageKey(database, undefined)).toThrow("Persistent reference storage requires");
    const key = resolveReferenceStorageKey(database, configured);
    const store = createReferenceWebhookSecretStore(key);
    const secret = `whsec_${"a".repeat(43)}`;
    const reference = await store.store({
      organizationId: "organization-a",
      subscriptionId: "subscription-a",
      version: 1,
      secret,
    });

    expect(JSON.stringify(reference)).not.toContain(secret);
    const restartedKey = resolveReferenceStorageKey(database, configured);
    const restarted = createReferenceWebhookSecretStore(restartedKey);
    expect(createReferencePaymentWebhookSecret(restartedKey)).toBe(createReferencePaymentWebhookSecret(key));
    await expect(restarted.resolve({
      organizationId: "organization-a",
      reference: reference.reference,
      keyId: reference.keyId,
    })).resolves.toBe(secret);
    await expect(store.resolve({
      organizationId: "organization-b",
      reference: reference.reference,
      keyId: reference.keyId,
    })).rejects.toThrow();

    await expect(createReferenceWebhookSecretStore(
      new Uint8Array(32).fill(8),
    ).resolve({
      organizationId: "organization-a",
      reference: reference.reference,
      keyId: reference.keyId,
    })).rejects.toThrow();
  });

  test("honors an already-aborted operation without storing a secret", async () => {
    const store = createReferenceWebhookSecretStore(new Uint8Array(32).fill(9));
    const controller = new AbortController();
    controller.abort();
    await expect(store.store({
      organizationId: "organization-a",
      subscriptionId: "subscription-a",
      version: 1,
      secret: `whsec_${"b".repeat(43)}`,
    }, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});
