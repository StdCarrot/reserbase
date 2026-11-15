import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";

import type { WebhookSecretStore } from "@reserbase/core";

const PURPOSE = "reserbase:reference-webhook-secret:v1";
const ENVELOPE_VERSION = "v1";

function framed(parts: readonly string[]) {
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const value = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.byteLength);
    buffers.push(length, value);
  }
  return Buffer.concat(buffers);
}

function assertSignal(signal?: AbortSignal) {
  if (signal?.aborted === true) {
    throw new DOMException("The webhook secret operation was aborted.", "AbortError");
  }
}

function boundedString(value: unknown, maximum: number, label: string) {
  if (
    typeof value !== "string"
    || value.length < 1
    || Buffer.byteLength(value, "utf8") > maximum
  ) throw new TypeError(`${label} is invalid.`);
  return value;
}

function decode(value: string, expectedBytes?: number) {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    throw new TypeError("The protected webhook secret is invalid.");
  }
  const result = Buffer.from(value, "base64url");
  if (
    result.toString("base64url") !== value
    || (expectedBytes !== undefined && result.byteLength !== expectedBytes)
  ) throw new TypeError("The protected webhook secret is invalid.");
  return result;
}

function protectedPayload(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("The protected webhook secret is invalid.");
  }
  const record = value as Readonly<Record<string, unknown>>;
  if (
    Object.keys(record).length !== 3
    || typeof record.subscriptionId !== "string"
    || record.subscriptionId.length < 1
    || record.subscriptionId.length > 64
    || !Number.isSafeInteger(record.version)
    || (record.version as number) < 1
    || typeof record.secret !== "string"
    || Buffer.byteLength(record.secret, "utf8") > 4_096
  ) throw new TypeError("The protected webhook secret is invalid.");
  return record as Readonly<{
    subscriptionId: string;
    version: number;
    secret: string;
  }>;
}

export function createReferenceWebhookSecretStore(
  suppliedProtectionKey: Uint8Array,
): WebhookSecretStore {
  if (
    !(suppliedProtectionKey instanceof Uint8Array)
    || suppliedProtectionKey.byteLength < 32
  ) throw new TypeError("Webhook secret protection requires at least 32 key bytes.");
  const master = Buffer.from(suppliedProtectionKey);
  const encryptionKey = createHmac("sha256", master)
    .update(`${PURPOSE}:encryption`, "utf8")
    .digest();
  const keyId = createHmac("sha256", master)
    .update(`${PURPOSE}:key-id`, "utf8")
    .digest("base64url");
  master.fill(0);

  return Object.freeze<WebhookSecretStore>({
    async store(input, options) {
      assertSignal(options?.signal);
      const organizationId = boundedString(
        input.organizationId,
        64,
        "Webhook secret organization identifier",
      );
      const subscriptionId = boundedString(
        input.subscriptionId,
        64,
        "Webhook secret subscription identifier",
      );
      if (!Number.isSafeInteger(input.version) || input.version < 1) {
        throw new TypeError("Webhook secret version is invalid.");
      }
      const secret = boundedString(input.secret, 4_096, "Webhook secret");
      const nonce = randomBytes(12);
      const plaintext = Buffer.from(JSON.stringify({
        subscriptionId,
        version: input.version,
        secret,
      }), "utf8");
      try {
        const cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce);
        cipher.setAAD(framed([PURPOSE, organizationId, keyId]));
        const ciphertext = Buffer.concat([
          cipher.update(plaintext),
          cipher.final(),
        ]);
        const reference = [
          ENVELOPE_VERSION,
          nonce.toString("base64url"),
          ciphertext.toString("base64url"),
          cipher.getAuthTag().toString("base64url"),
        ].join(".");
        if (reference.length > 512) {
          throw new TypeError("The protected webhook secret is too large.");
        }
        return Object.freeze({
          reference,
          keyId,
          version: input.version,
        });
      } finally {
        plaintext.fill(0);
      }
    },

    async resolve(input, options) {
      assertSignal(options?.signal);
      const organizationId = boundedString(
        input.organizationId,
        64,
        "Webhook secret organization identifier",
      );
      const suppliedKeyId = boundedString(
        input.keyId,
        128,
        "Webhook secret key identifier",
      );
      if (suppliedKeyId !== keyId) {
        throw new TypeError("The webhook secret is unavailable.");
      }
      const reference = boundedString(
        input.reference,
        512,
        "Webhook secret reference",
      );
      const [version, nonceValue, ciphertextValue, tagValue, extra] =
        reference.split(".");
      if (
        version !== ENVELOPE_VERSION
        || nonceValue === undefined
        || ciphertextValue === undefined
        || tagValue === undefined
        || extra !== undefined
      ) throw new TypeError("The protected webhook secret is invalid.");
      let plaintext: Buffer | undefined;
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          encryptionKey,
          decode(nonceValue, 12),
        );
        decipher.setAAD(framed([PURPOSE, organizationId, keyId]));
        decipher.setAuthTag(decode(tagValue, 16));
        plaintext = Buffer.concat([
          decipher.update(decode(ciphertextValue)),
          decipher.final(),
        ]);
        const payload = protectedPayload(JSON.parse(plaintext.toString("utf8")));
        assertSignal(options?.signal);
        return payload.secret;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        throw new TypeError("The protected webhook secret is invalid.", {
          cause: error,
        });
      } finally {
        plaintext?.fill(0);
      }
    },

    async remove(_input, options) {
      assertSignal(options?.signal);
    },
  });
}
