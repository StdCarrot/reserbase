import {
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;

export function encodeBase32(value: Uint8Array) {
  let bits = "";
  for (const byte of value) {
    bits += byte.toString(2).padStart(8, "0");
  }
  let encoded = "";
  for (let offset = 0; offset < bits.length; offset += 5) {
    const chunk = bits.slice(offset, offset + 5).padEnd(5, "0");
    encoded += base32Alphabet[Number.parseInt(chunk, 2)];
  }
  return encoded;
}

export function createTotpSecret() {
  return randomBytes(20);
}

export function totpCounter(timestamp: Date) {
  return Math.floor(timestamp.getTime() / (TOTP_PERIOD_SECONDS * 1_000));
}

export function generateTotpCode(secret: Uint8Array, counter: number) {
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new TypeError("TOTP counter is invalid.");
  }
  const counterBytes = Buffer.alloc(8);
  counterBytes.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", secret).update(counterBytes).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = (
    ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff)
  );
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, "0");
}

export function verifyTotpCode(
  secret: Uint8Array,
  suppliedCode: string,
  currentCounter: number,
) {
  if (!/^[0-9]{6}$/u.test(suppliedCode)) {
    return undefined;
  }
  const supplied = Buffer.from(suppliedCode, "ascii");
  for (const offset of [-1, 0, 1] as const) {
    const counter = currentCounter + offset;
    if (counter < 0) {
      continue;
    }
    const candidate = Buffer.from(
      generateTotpCode(secret, counter),
      "ascii",
    );
    if (timingSafeEqual(candidate, supplied)) {
      return counter;
    }
  }
  return undefined;
}

export function createTotpUri(input: Readonly<{
  accountLabel: string;
  issuer: string;
  secret: string;
}>) {
  if (
    typeof input.accountLabel !== "string"
    || input.accountLabel.trim().length === 0
    || Array.from(input.accountLabel).length > 128
    || typeof input.issuer !== "string"
    || input.issuer.trim().length === 0
    || Array.from(input.issuer).length > 128
  ) {
    throw new TypeError("TOTP enrollment labels are invalid.");
  }
  const label = encodeURIComponent(`${input.issuer}:${input.accountLabel}`);
  const query = new URLSearchParams({
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    issuer: input.issuer,
    period: String(TOTP_PERIOD_SECONDS),
    secret: input.secret,
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
