import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { promisify } from "node:util";

import { createDefaultIdentityService, createExternalIdentityService } from "@reserbase/auth";
import { compactUtcInstant, compactZonedInstant, serializeTimeZone } from "@reserbase/caldav";
import type { DataSource } from "typeorm";

import { runAgentBrowserSmoke } from "@reserbase/testing";
import { meetingRoomDate, meetingRoomIds as ids, meetingRoomTimeZone } from "../src/release-fixture.js";
import { waitForEmptyBrowserInventory, withBrowserCleanup } from "./browser-harness.ts";

type IdentitySurface = "headless" | "browser" | "protocol";

interface MeetingRoomIdentityRun {
  readonly origin: string;
  readonly dataSource: DataSource;
  readonly credentialProtectionKey: Uint8Array;
  readonly password: string;
  readonly surface: IdentitySurface;
}

const api = "/api/reserbase/v1";
const auth = "/api/reserbase/auth";
const csrfCookie = "__Host-reserbase_csrf";
const sessionCookie = "__Host-reserbase_session";

export async function prepareMeetingRoomIdentity(
  dataSource: DataSource,
  credentialProtectionKey: Uint8Array,
) {
  const serverRoles = dataSource.getRepository("ReserbasePrincipalSystemRole");
  await serverRoles.insert({ principalId: ids.admin, role: "SYSTEM_ADMIN" });
  const identity = createDefaultIdentityService({ dataSource, credentialProtectionKey });
  const password = `MeetingRoom!${randomBytes(24).toString("base64url")}`;
  await identity.setPassword({ principalId: ids.admin, password });
  return password;
}

function cookie(response: Response, name: string) {
  for (const value of response.headers.getSetCookie()) {
    const [pair] = value.split(";");
    if (pair?.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  throw new Error(`Meeting-room authentication did not issue ${name}`);
}

function http(origin: string, path: string, options?: RequestInit) {
  return fetch(new URL(path, origin), {
    ...options, redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
}

async function passwordSession(origin: string, password: string) {
  const path = `${auth}/interactions/sign-in`;
  const view = await http(origin, path);
  assert.equal(view.status, 200);
  const csrf = cookie(view, csrfCookie);
  await view.body?.cancel();
  const response = await http(origin, path, {
    method: "POST",
    headers: { origin, cookie: `${csrfCookie}=${csrf}` },
    body: new URLSearchParams({
      csrfToken: csrf, organizationId: ids.organization,
      principalId: ids.admin, password,
    }),
  });
  assert.equal(response.status, 303);
  const session = cookie(response, sessionCookie);
  await response.body?.cancel();
  return session;
}

function managementRequest(origin: string, session: string) {
  const csrf = randomBytes(24).toString("base64url");
  return (path: string, method = "GET", body?: object, idempotent = false) => http(origin, api + path, {
    method,
    headers: {
      cookie: `${sessionCookie}=${session}; __Host-reserbase.csrf=${csrf}`,
      "x-csrf-token": csrf,
      "x-organization-id": ids.organization,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(idempotent ? { "idempotency-key": `mr-identity-${randomUUID()}` } : {}),
      origin,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function oneTimeSecret(response: Response) {
  assert.equal(response.status, 201);
  assert(response.headers.get("cache-control")?.includes("no-store"));
  const value = await response.json() as { resource: Record<string, unknown>; secret: unknown };
  assert(typeof value.secret === "string" && value.secret.length > 20, "Credential issuance did not return a secret");
  return { resource: value.resource, secret: value.secret };
}

async function assertOneTimePolicy(response: Response) {
  const rejection = await response.json() as { code?: string };
  assert.equal(response.status, 400, `One-time issuance returned ${rejection.code ?? "no public code"}`);
  assert.equal(rejection.code, "IDEMPOTENCY_NOT_SUPPORTED");
}

async function assertSecretAbsent(response: Response, secret: string, identifier: string) {
  assert.equal(response.status, 200);
  const text = await response.text();
  assert(text.includes(identifier), "Credential list did not include the issued identifier");
  assert(!text.includes(secret), "Credential list returned an issued secret");
}

async function bearerOrganization(origin: string, token: string) {
  return http(origin, `${api}/organization`, {
    headers: { authorization: `Bearer ${token}`, "x-organization-id": ids.organization },
  });
}

async function assertNoTrustedOrganization(response: Response) {
  const rejected = await response.json() as { code?: string };
  assert(
    (response.status === 400 && rejected.code === "ORGANIZATION_CONTEXT_REQUIRED")
    || (response.status === 401 && rejected.code === "AUTHENTICATED_PRINCIPAL_REQUIRED"),
    `Expected an unauthenticated response, received ${response.status} ${rejected.code ?? "without a code"}`,
  );
}

async function assertOrganization(response: Response) {
  assert.equal(response.status, 200);
  const organization = await response.json() as { organizationId?: string };
  assert.equal(organization.organizationId, ids.organization);
}

async function accessToken(response: Response) {
  assert.equal(response.status, 200);
  const json = await response.json() as { access_token?: string; token_type?: string };
  assert(json.access_token?.split(".").length === 3 && json.token_type === "Bearer", "Expected an issued JWT");
  return json.access_token;
}

function id(resource: Record<string, unknown>, name: string) {
  assert(typeof resource[name] === "string" && resource[name].length > 0, "Missing issued credential identifier");
  return resource[name];
}

async function headless(input: MeetingRoomIdentityRun) {
  const { credentialProtectionKey, dataSource, origin, password } = input;
  const session = await passwordSession(origin, password);
  const manage = managementRequest(origin, session);
  await assertOrganization(await manage("/organization"));

  const exchange = (secret: string) => http(origin, `${auth}/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiCredential: secret, organizationId: ids.organization }),
  });
  const credential = {
    label: "Meeting-room API credential",
    scopes: ["api:read"],
    subjectKind: "USER",
  };
  await assertOneTimePolicy(await manage("/credentials/api", "POST", credential, true));
  const issued = await oneTimeSecret(await manage("/credentials/api", "POST", credential));
  const credentialId = id(issued.resource, "credentialId");
  await assertSecretAbsent(await manage("/credentials/api"), issued.secret, credentialId);
  await assertNoTrustedOrganization(await bearerOrganization(origin, issued.secret));
  const bearer = await accessToken(await exchange(issued.secret));
  await assertOrganization(await bearerOrganization(origin, bearer));
  const revoke = await manage(`/credentials/api/${credentialId}`, "DELETE", undefined, true);
  assert.equal(revoke.status, 204);
  await revoke.body?.cancel();
  const revoked = await exchange(issued.secret);
  assert.equal(revoked.status, 401);
  await revoked.body?.cancel();
  const previouslyIssued = await bearerOrganization(origin, bearer);
  const preExpiryResourceStatus = previouslyIssued.status;
  if (preExpiryResourceStatus === 200) await assertOrganization(previouslyIssued);
  else await assertNoTrustedOrganization(previouslyIssued);

  const external = createExternalIdentityService({ dataSource, credentialProtectionKey });
  const issuer = `${origin}/fixture-provider`;
  const subject = `meeting-room-${randomUUID()}`;
  const link = await manage("/system/external-identities", "POST", {
    issuer, principalId: ids.admin, subject,
  }, true);
  assert.equal(link.status, 201);
  const linkInfo = await link.json() as Record<string, unknown>;
  const completeExternal = async () => {
    const transaction = await external.begin({ providerId: "fixture-provider", redirectUri: `${origin}/auth/callback` });
    // The host owns provider verification. This fixture supplies verified
    // claims at that boundary and uses the meeting-room identity store.
    return external.complete({
      state: transaction.state,
      verifier: async () => ({ issuer, nonce: transaction.nonce, subject }),
    });
  };
  const resolved = await completeExternal();
  assert.equal(resolved.principalId, ids.admin);
  const identity = createDefaultIdentityService({ dataSource, credentialProtectionKey });
  const externalSession = await identity.issueSession({
    expiresInSeconds: 300,
    organizationId: ids.organization,
    permissionVersion: 0,
    principalId: resolved.principalId,
    source: "EXTERNAL",
  });
  await assertOrganization(await managementRequest(origin, externalSession.token)("/organization"));
  const unlink = await manage(`/system/external-identities/${id(linkInfo, "externalIdentityId")}`, "DELETE", undefined, true);
  assert.equal(unlink.status, 204);
  await unlink.body?.cancel();
  await assert.rejects(completeExternal, /External identity is not linked/u);
  return {
    signIn: "authenticated",
    external: "linked principal established and link revoked",
    apiCredential: "issued, exchanged, not listed, revoked for new exchanges",
    preExpiryResourceStatus,
  };
}

async function withOAuthClient(input: MeetingRoomIdentityRun) {
  const { origin, password } = input;
  const manage = managementRequest(origin, await passwordSession(origin, password));
  const clientId = `mr-service-${randomUUID()}`;
  const client = {
    clientId, clientType: "CONFIDENTIAL", scopes: ["api:read"],
    grantTypes: ["client_credentials"], redirectUris: [],
  };
  await assertOneTimePolicy(await manage("/system/oauth-clients", "POST", client, true));
  const create = await oneTimeSecret(await manage("/system/oauth-clients", "POST", client));
  await assertSecretAbsent(await manage("/system/oauth-clients"), create.secret, clientId);
  const tokenResponse = () => http(origin, `${auth}/token`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${clientId}:${create.secret}`).toString("base64")}` },
    body: new URLSearchParams({
      grant_type: "client_credentials", resource: `${origin}${api}`, scope: "api:read",
    }),
  });
  const token = await accessToken(await tokenResponse());
  const header = (jwt: string): { kid?: string } => JSON.parse(
    Buffer.from(jwt.split(".")[0]!, "base64url").toString("utf8"),
  );
  assert(header(token).kid);
  const rotation = await manage("/system/signing-keys/rotate", "POST", { overlapSeconds: 60 }, true);
  assert.equal(rotation.status, 201);
  await rotation.body?.cancel();
  const rotated = await accessToken(await tokenResponse());
  assert.notEqual(header(rotated).kid, header(token).kid);
  const revoke = await manage(`/system/oauth-clients/${clientId}`, "DELETE", undefined, true);
  assert.equal(revoke.status, 204);
  await revoke.body?.cancel();
  const revoked = await tokenResponse();
  assert.equal(revoked.status, 401);
  await revoked.body?.cancel();
  return manage;
}

async function protocol(input: MeetingRoomIdentityRun) {
  const { origin } = input;
  const manage = await withOAuthClient(input);
  const path = `/reserbase/dav/principals/${ids.admin}/`;
  const credential = { label: "Meeting-room CalDAV" };
  await assertOneTimePolicy(await manage("/credentials/caldav", "POST", credential, true));
  const password = await oneTimeSecret(await manage("/credentials/caldav", "POST", credential));
  const applicationPasswordId = id(password.resource, "applicationPasswordId");
  await assertSecretAbsent(await manage("/credentials/caldav"), password.secret, applicationPasswordId);
  const authorization = `Basic ${Buffer.from(`${ids.organization}/${ids.admin}:${password.secret}`).toString("base64")}`;
  const discover = () => http(origin, path, {
    method: "PROPFIND",
    headers: { authorization, depth: "0", "content-type": "application/xml; charset=utf-8" },
    body: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>',
  });
  const found = await discover();
  assert.equal(found.status, 207);
  assert((await found.text()).includes(ids.admin), "CalDAV discovery returned the wrong principal");
  const date = await meetingRoomDate(input.dataSource);
  const filter = new URLSearchParams({
    serviceOfferingId: ids.offering,
    startLocalDate: date,
    endLocalDate: date,
    durationMinutes: "30",
  });
  const availability = await manage(`/availability?${filter}`);
  assert.equal(availability.status, 200);
  const slots = await availability.json() as readonly { startInstant: string; endInstant: string }[];
  const slot = slots[0];
  assert(slot, "Meeting-room offering did not expose calendar booking times");
  const uid = `mr-cx09-${randomUUID()}@example.invalid`;
  const year = Number(date.slice(0, 4));
  const event = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Reserbase//Meeting room//EN",
    ...serializeTimeZone(meetingRoomTimeZone, year, year),
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${compactUtcInstant(new Date().toISOString())}`, "SEQUENCE:0",
    `DTSTART;TZID=${meetingRoomTimeZone}:${compactZonedInstant(slot.startInstant, meetingRoomTimeZone)}`,
    `DTEND;TZID=${meetingRoomTimeZone}:${compactZonedInstant(slot.endInstant, meetingRoomTimeZone)}`,
    "SUMMARY:Meeting-room calendar booking",
    `X-RESERBASE-SERVICE-OFFERING-ID:${ids.offering}`, "X-RESERBASE-PARTY-SIZE:1",
    "X-RESERBASE-RESOURCE-SELECTIONS:" + JSON.stringify([{
      requirementId: `${ids.offering}-room`, targetKind: "RESOURCE", targetId: ids.room,
    }]),
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const objectPath = `/reserbase/dav/calendars/${ids.admin}/bookings/cx09.ics`;
  const created = await http(origin, objectPath, {
    method: "PUT", headers: { authorization, "content-type": "text/calendar", "if-none-match": "*" },
    body: event,
  });
  if (created.status !== 201) {
    const failure = /<R:([a-z-]+)\/>/u.exec(await created.text())?.[1];
    assert.equal(created.status, 201, `CalDAV create returned ${failure ?? "no public code"}`);
  }
  const etag = created.headers.get("etag");
  assert(etag);
  await created.body?.cancel();
  const read = await http(origin, objectPath, { headers: { authorization } });
  assert.equal(read.status, 200);
  assert((await read.text()).includes(`UID:${uid}`), "Calendar object lost its stable UID");
  const bookingWhere = {
    organizationId: ids.organization, serviceOfferingId: ids.offering,
    createdByPrincipalId: ids.admin, startAt: new Date(slot.startInstant),
  };
  const bookings = input.dataSource.getRepository("ReserbaseBooking");
  const booking = await bookings.findOneByOrFail(bookingWhere);
  assert.equal(booking.status, "CONFIRMED");
  const deleted = await http(origin, objectPath, { method: "DELETE", headers: { authorization, "if-match": etag } });
  assert.equal(deleted.status, 204);
  const cancelled = await bookings.findOneByOrFail(bookingWhere);
  assert.equal(cancelled.bookingId, booking.bookingId);
  assert.equal(cancelled.status, "CANCELLED");

  const revoke = await manage(`/credentials/caldav/${applicationPasswordId}`, "DELETE", undefined, true);
  assert.equal(revoke.status, 204);
  await revoke.body?.cancel();
  const denied = await discover();
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  return {
    oauth: "confidential issuance, signing rotation and revocation",
    caldav: "principal discovery, meeting-room booking and cancellation, application-password revocation",
    booking: { id: booking.bookingId, offeredBy: ids.offering, finalStatus: cancelled.status, stableUid: uid },
  };
}

const fillTotp = `(async () => {
  const secret = document.querySelector('main > p code')?.textContent?.trim();
  const field = document.querySelector('input[name=code]');
  if (!secret || !(field instanceof HTMLInputElement)) throw new Error('TOTP enrollment form is incomplete');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = Array.from(secret, (character) => alphabet.indexOf(character).toString(2).padStart(5, '0')).join('');
  const bytes = Uint8Array.from(Array.from({length: Math.floor(bits.length / 8)}, (_, index) =>
    parseInt(bits.slice(index * 8, index * 8 + 8), 2)));
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(Math.floor(Date.now()/30000)));
  const key = await crypto.subtle.importKey('raw', bytes, {name:'HMAC', hash:'SHA-1'}, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, counter));
  const offset = signature[signature.length - 1] & 15;
  const digits = new DataView(signature.buffer).getUint32(offset) & 0x7fffffff;
  field.value = String(digits % 1000000).padStart(6, '0');
  return true;
})()`;

async function runIdentityBrowser(input: MeetingRoomIdentityRun, environment: NodeJS.ProcessEnv) {
  const { origin, password, dataSource } = input;
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const authorize = new URL(`${auth}/auth`, origin);
  authorize.search = new URLSearchParams({
    client_id: "reserbase-reference-public",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256", nonce: state, prompt: "consent",
    redirect_uri: `${origin}/auth/callback`, resource: `${origin}${api}`,
    response_type: "code", scope: "openid api:read", state,
  }).toString();
  const started = await http(origin, authorize.pathname + authorize.search);
  const redirect = started.headers.get("location");
  await started.body?.cancel();
  assert((started.status === 302 || started.status === 303) && redirect,
    `OAuth authorization did not redirect: ${started.status}`);
  const interaction = new URL(redirect, origin);
  const publicError = interaction.searchParams.get("error");
  assert(publicError === null, `OAuth authorization rejected the fixture: ${publicError}`);
  assert.equal(interaction.pathname, `${auth}/interactions/consent`);
  const result = await runAgentBrowserSmoke({
    origin,
    environment,
    sessionPrefix: "mr-cx09",
    sensitiveValues: [password, verifier, state],
    expectedSnapshotText: "Meeting",
    interactionCommands: [
      ["open", authorize.href],
      ["wait", "input[name=principalId]"],
      ["fill", "input[name=principalId]", ids.admin],
      ["fill", "input[name=organizationId]", ids.organization],
      ["fill", "input[name=password]", password],
      ["click", "button[type=submit]"],
      ["wait", "button[name=decision][value=approve]"],
      ["click", "button[name=decision][value=approve]"],
      ["wait", "--url", `${origin}/auth/callback*`],
      ["eval", `(async () => {
        const url = new URL(location.href);
        const code = url.searchParams.get("code");
        if (url.searchParams.get("state") !== ${JSON.stringify(state)} || !code) throw new Error("OAuth authorization code unavailable");
        const tokenResponse = await fetch("/api/reserbase/auth/token", { method: "POST", body: new URLSearchParams({
          grant_type: "authorization_code", client_id: "reserbase-reference-public", code,
          code_verifier: ${JSON.stringify(verifier)}, redirect_uri: url.origin + "/auth/callback",
          resource: url.origin + "/api/reserbase/v1",
        }) });
        if (!tokenResponse.ok) throw new Error("OAuth authorization code exchange failed");
        const token = await tokenResponse.json();
        if (token.token_type !== "Bearer" || typeof token.access_token !== "string") throw new Error("OAuth token contract failed");
        return {evidence:{caseId:"CX-09",status:200}};
      })()`],
      ["open", `${origin}/reserbase/auth/totp`],
      ["click", "button[type=submit]"],
      ["wait", "input[name=code]"],
      ["eval", fillTotp],
      ["click", "button[type=submit]"],
      ["wait", "#recovery-codes-title"],
      ["open", origin],
    ],
  });
  const persisted = await createDefaultIdentityService({
    dataSource, credentialProtectionKey: input.credentialProtectionKey,
  }).readMultiFactor({ principalId: ids.admin });
  assert(persisted.totpEnabled);
  assert.equal(persisted.recoveryCodesRemaining, 10);
  return { signIn: "authenticated", oauth: "authorization code with consent", totp: "enrolled", browserSession: result.session, close: result.close.value };
}

async function browser(input: MeetingRoomIdentityRun) {
  // Agent-browser socket paths must stay below macOS's Unix socket limit.
  const socketDirectory = await mkdtemp("/tmp/rb-mr.");
  const environment: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "test",
    AGENT_BROWSER_DEFAULT_TIMEOUT: "10000",
    AGENT_BROWSER_SOCKET_DIR: socketDirectory,
    AGENT_BROWSER_NAMESPACE: undefined,
  };
  return withBrowserCleanup(() => runIdentityBrowser(input, environment), async () => {
    const listSessions = promisify(execFile);
    await waitForEmptyBrowserInventory(async (timeout) => {
      try {
        const { stdout } = await listSessions("agent-browser", ["--json", "session", "list"], {
          env: { ...process.env, ...environment }, timeout,
        });
        return stdout;
      } catch {
        throw new Error("Agent Browser could not list the private meeting-room sessions.");
      }
    });
    await rm(socketDirectory, { recursive: true });
  });
}

export function runMeetingRoomIdentity(input: MeetingRoomIdentityRun) {
  switch (input.surface) {
    case "headless": return headless(input);
    case "browser": return browser(input);
    case "protocol": return protocol(input);
  }
}
