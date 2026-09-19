import { randomBytes } from "node:crypto";

export function createRecoveryCode() {
  const encoded = randomBytes(15).toString("base64url").toUpperCase();
  return [
    encoded.slice(0, 5),
    encoded.slice(5, 10),
    encoded.slice(10, 15),
    encoded.slice(15, 20),
  ].join("-");
}

export function validateRecoveryCode(value: string) {
  if (!/^[A-Z0-9_-]{5}(?:-[A-Z0-9_-]{5}){3}$/u.test(value)) {
    return undefined;
  }
  return value;
}
