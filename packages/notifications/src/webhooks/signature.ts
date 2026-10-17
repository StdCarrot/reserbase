import { createHmac, timingSafeEqual } from "node:crypto";

const TIMESTAMP = /^\d{1,16}$/u;
const SIGNATURE = /^v1=([a-f0-9]{64})$/u;

function timestamp(value: unknown): string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) {
    throw new TypeError("Webhook signature timestamp is invalid.");
  }
  return value;
}

function body(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > 65_536) {
    throw new TypeError("Webhook signature body is invalid.");
  }
  return value;
}

function secret(value: unknown): string {
  if (
    typeof value !== "string"
    || value.length < 16
    || Buffer.byteLength(value, "utf8") > 4_096
  ) {
    throw new TypeError("Webhook signing secret is invalid.");
  }
  return value;
}

function digest(timestampValue: string, bodyValue: Uint8Array, secretValue: string) {
  return createHmac("sha256", secretValue)
    .update(timestampValue, "utf8")
    .update(".", "utf8")
    .update(bodyValue)
    .digest("hex");
}

export function createWebhookSignatureHeader(input: Readonly<{
  timestamp: string;
  body: Uint8Array;
  secrets: readonly string[];
}>): string {
  if (
    typeof input !== "object"
    || input === null
    || !Array.isArray(input.secrets)
    || input.secrets.length < 1
    || input.secrets.length > 2
  ) {
    throw new TypeError("Webhook signature input is invalid.");
  }
  const acceptedTimestamp = timestamp(input.timestamp);
  const acceptedBody = body(input.body);
  const acceptedSecrets = input.secrets.map(secret);
  if (new Set(acceptedSecrets).size !== acceptedSecrets.length) {
    throw new TypeError("Webhook signing secrets must be distinct.");
  }
  return acceptedSecrets.map((value) => (
    `v1=${digest(acceptedTimestamp, acceptedBody, value)}`
  )).join(",");
}

export function verifyWebhookSignatureHeader(input: Readonly<{
  timestamp: string;
  body: Uint8Array;
  secret: string;
  signature: string;
}>): boolean {
  const expected = Buffer.from(digest(
    timestamp(input.timestamp),
    body(input.body),
    secret(input.secret),
  ), "ascii");
  if (typeof input.signature !== "string" || input.signature.length > 256) {
    return false;
  }
  return input.signature.split(",").some((entry) => {
    const match = SIGNATURE.exec(entry);
    if (match === null) return false;
    const supplied = Buffer.from(match[1]!, "ascii");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  });
}
