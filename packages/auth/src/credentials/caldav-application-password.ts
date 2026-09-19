import { randomBytes, randomUUID } from "node:crypto";

import {
  credentialDigest,
  type CredentialProtectionContext,
} from "./credential-protection.js";

export const CALDAV_APPLICATION_PASSWORD_SCOPES = Object.freeze([
  "calendar:read",
  "calendar:write",
]);

export function issueOpaqueApplicationPassword(
  protection: CredentialProtectionContext,
) {
  const applicationPasswordId = randomUUID();
  const secret = `rb_cal_${applicationPasswordId}.${randomBytes(32).toString("base64url")}`;
  return Object.freeze({
    applicationPasswordId,
    secret,
    secretHash: credentialDigest(
      protection,
      "caldav-application-password",
      secret,
    ),
  });
}

export function parseOpaqueApplicationPassword(value: string) {
  const match = /^rb_cal_([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/u
    .exec(value);
  return match === null ? undefined : Object.freeze({
    applicationPasswordId: match[1]!,
    secret: value,
  });
}
