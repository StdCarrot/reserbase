import { createHash, timingSafeEqual } from "node:crypto";

export interface OperationalProbeAuthorizer {
  authorize(request: Request): boolean;
}

export type OperationalProbeAccess = "public" | OperationalProbeAuthorizer;

export function createOperationalProbeBearerAccess(
  token: string | undefined,
): OperationalProbeAuthorizer {
  if (token === undefined) return Object.freeze({ authorize: () => false });
  if (!/^[A-Za-z0-9_-]{32,256}$/u.test(token)) {
    throw new TypeError("The operational probe token must contain 32 to 256 base64url characters.");
  }
  const secret = createHash("sha256").update(token).digest();
  return Object.freeze({
    authorize(request: Request) {
      const header = request.headers.get("authorization");
      if (header === null || header.length > 263) return false;
      const credential = /^Bearer ([A-Za-z0-9_-]{32,256})$/iu.exec(header)?.[1];
      return credential !== undefined
        && timingSafeEqual(secret, createHash("sha256").update(credential).digest());
    },
  });
}

export function resolveOperationalProbeAccess(input: OperationalProbeAccess | undefined) {
  if (input === undefined) return () => false;
  if (input === "public") return () => true;
  if (input === null || typeof input !== "object" || typeof input.authorize !== "function") {
    throw new TypeError("Operational probe access is invalid.");
  }
  const authorize = input.authorize.bind(input);
  return (request: Request) => {
    try {
      return authorize(request) === true;
    } catch {
      return false;
    }
  };
}
