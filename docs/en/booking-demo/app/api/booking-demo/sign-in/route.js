import { createHash, randomBytes } from "node:crypto";
import { readBoundedRequestBody, RequestBodyError } from "@reserbase/core";
import { createTypeOrmRateLimitRepository } from "@reserbase/typeorm";
import {
  createIdentity, demoOrigin, initializeDataSource, organizationId, principalId, sessionCookieName,
} from "../../../../lib/demo.mjs";

export const runtime = "nodejs";

export async function POST(request) {
  const headers = new Headers({ "cache-control": "no-store" });
  const respond = (status) => new Response(null, { status, headers });
  const origin = demoOrigin();
  if (request.headers.get("host") !== new URL(origin).host
    || request.headers.get("origin") !== origin) return respond(403);
  if (request.headers.get("content-type") !== "application/json") return respond(400);
  let input;
  try {
    const body = await readBoundedRequestBody(request, 4096);
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (error) {
    return respond(error instanceof RequestBodyError ? error.status : 400);
  }
  if (input?.principalId !== principalId || typeof input.password !== "string") return respond(401);

  const dataSource = await initializeDataSource();
  const rateLimitKey = "booking-demo:sign-in";
  const bucketKey = createHash("sha256").update(rateLimitKey).digest("hex");
  const limit = await createTypeOrmRateLimitRepository(dataSource).consume({ bucketKey, limit: 12, windowSeconds: 60 });
  if (!limit.allowed) return respond(429);

  const identity = createIdentity(dataSource);
  if (!await identity.verifyPassword({ principalId, password: input.password, rateLimitKey })) return respond(401);
  const session = await identity.issueSession({
    principalId, organizationId, permissionVersion: 1, expiresInSeconds: 300, source: "PASSWORD",
  });
  const csrf = randomBytes(32).toString("base64url");
  const attributes = "Path=/; Max-Age=300; Secure; SameSite=Strict";
  headers.append("set-cookie", `${sessionCookieName}=${session.token}; ${attributes}; HttpOnly`);
  headers.append("set-cookie", `__Host-reserbase.csrf=${csrf}; ${attributes}`);
  return respond(204);
}
