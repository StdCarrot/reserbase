import {
  runAgentBrowserSmoke,
  withProductionHost,
} from "../packages/testing/dist/index.js";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { prepareReferenceDatabase } from "../apps/reference-next/test/support/prepare-reference-database.ts";

const packageDirectory = fileURLToPath(
  new URL("../apps/reference-next", import.meta.url),
);
const principalId = "stage-4-1-browser-principal";
const organizationId = "stage-4-1-browser-organization";
const approveRequestId = "stage-4-1-approve";
const denyRequestId = "stage-4-1-deny";
const password = `Stage4!${randomBytes(18).toString("base64url")}`;
const replacementPassword = `Stage4!${randomBytes(18).toString("base64url")}`;
const recoveredPassword = `Stage4!${randomBytes(18).toString("base64url")}`;
const wrongPassword = `Wrong!${randomBytes(18).toString("base64url")}`;
const sensitiveValues = Object.freeze([
  password,
  replacementPassword,
  recoveredPassword,
  wrongPassword,
]);
const redact = (value: string) => sensitiveValues.reduce(
  (current, secret) => current.replaceAll(secret, "[REDACTED]"),
  value,
);
const referenceRequire = createRequire(
  new URL("../apps/reference-next/package.json", import.meta.url),
);

function fixtureEnvironment(renderer: "default" | "host") {
  return Object.freeze({
    RESERBASE_REFERENCE_FIXTURE_BUILD: "1",
    RESERBASE_STAGE_4_1_BROWSER_FIXTURE: "1",
    RESERBASE_STAGE_4_1_ORGANIZATION_ID: organizationId,
    RESERBASE_STAGE_4_1_PASSWORD: password,
    RESERBASE_STAGE_4_1_PRINCIPAL_ID: principalId,
    RESERBASE_STAGE_4_1_RENDERER: renderer,
  });
}

function authorizationUrl(
  origin: string,
  state: string,
  promptConsent = false,
  redirectUri = `${origin}/auth/callback`,
) {
  const verifier = `${state}-${"v".repeat(48)}`;
  const authorize = new URL(`${origin}/api/reserbase/auth/auth`);
  authorize.search = new URLSearchParams({
    client_id: "reserbase-reference-public",
    code_challenge: createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url"),
    code_challenge_method: "S256",
    nonce: `${state}-nonce`,
    ...(promptConsent ? { prompt: "consent" } : {}),
    redirect_uri: redirectUri,
    resource: `${origin}/api/reserbase/v1`,
    response_type: "code",
    scope: "openid api:read",
    state,
  }).toString();
  return authorize.href;
}

function assertInteractionResponse(response: Response, path: string) {
  const csrfCookie = response.headers.get("set-cookie") ?? "";
  if (
    response.status !== 200
    || response.headers.get("cache-control")?.includes("no-store") !== true
    || response.headers.get("content-security-policy")
      ?.includes("frame-ancestors 'none'") !== true
    || response.headers.get("x-frame-options") !== "DENY"
    || !/^__Host-reserbase_csrf=[^;]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/u
      .test(csrfCookie)
  ) {
    throw new Error(
      `Unexpected production ${path} interaction response: ${response.status}`,
    );
  }
}

type PreparedCookie = Readonly<{
  expires: number;
  httpOnly: boolean;
  name: string;
  path: string;
  sameSite: "Lax" | "Strict" | "None";
  secure: boolean;
  value: string;
}>;

type PreparedAuthorization = Readonly<{
  caseId: string;
  consentCaseId: string;
  state: string;
  url: string;
}>;

function preparedCookie(header: string, expectedName: string): PreparedCookie {
  const parts = header.split(";").map((part) => part.trim());
  const [name, ...valueParts] = (parts.shift() ?? "").split("=");
  const attributes = new Map(parts.map((part) => {
    const [key, ...attributeValue] = part.split("=");
    return [key!.toLowerCase(), attributeValue.join("=")];
  }));
  const maxAge = Number(attributes.get("max-age"));
  const expiresAt = Date.parse(attributes.get("expires") ?? "");
  const sameSiteValue = attributes.get("samesite")?.toLowerCase();
  const sameSite = sameSiteValue === "lax"
    ? "Lax"
    : sameSiteValue === "strict"
      ? "Strict"
      : sameSiteValue === "none"
        ? "None"
        : undefined;
  const expires = Number.isFinite(maxAge) && maxAge > 0
    ? Math.floor(Date.now() / 1_000) + maxAge
    : Number.isFinite(expiresAt)
      ? Math.floor(expiresAt / 1_000)
      : Number.NaN;
  if (
    name !== expectedName
    || valueParts.length === 0
    || valueParts.join("=").length === 0
    || attributes.get("path") === undefined
    || !Number.isFinite(expires)
    || expires <= Date.now() / 1_000
    || sameSite === undefined
  ) {
    throw new Error(`Prepared ${expectedName} cookie was invalid`);
  }
  return Object.freeze({
    expires,
    httpOnly: attributes.has("httponly"),
    name,
    path: attributes.get("path")!,
    sameSite,
    secure: attributes.has("secure"),
    value: valueParts.join("="),
  });
}

function responseCookie(response: Response, name: string) {
  const header = response.headers.getSetCookie().find((candidate) => (
    candidate.startsWith(`${name}=`)
  ));
  if (header === undefined) throw new Error(`Prepared ${name} cookie was absent`);
  return preparedCookie(header, name);
}

function cookieCommands(cookie: PreparedCookie, origin: string) {
  return [
    "cookies",
    "set",
    cookie.name,
    cookie.value,
    "--url",
    origin,
    "--path",
    cookie.path,
    ...(cookie.httpOnly ? ["--httpOnly"] : []),
    ...(cookie.secure ? ["--secure"] : []),
    "--sameSite",
    cookie.sameSite,
    "--expires",
    String(cookie.expires),
  ] as const;
}

async function preparePasswordResetTransaction(origin: string) {
  const path = "/api/reserbase/auth/interactions/sign-in";
  const view = await fetch(`${origin}${path}`);
  const csrf = responseCookie(view, "__Host-reserbase_csrf");
  await view.body?.cancel();
  const response = await fetch(`${origin}${path}`, {
    body: new URLSearchParams({
      csrfToken: csrf.value,
      organizationId,
      password,
      principalId,
    }),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `${csrf.name}=${csrf.value}`,
      origin,
    },
    method: "POST",
    redirect: "manual",
  });
  const session = responseCookie(response, "__Host-reserbase_session");
  if (response.status !== 303 || response.headers.get("location") !== "/") {
    throw new Error("Password-reset transaction preparation failed");
  }
  await response.body?.cancel();
  return Object.freeze({
    cookie: session,
    evidence: Object.freeze({
      caseId: "M4.1-T03-PASSWORD-RESET-PREPARED",
      credentialDigest: createHash("sha256")
        .update(session.value, "utf8")
        .digest("hex"),
      status: 303,
    }),
  });
}

function prepareAuthorizationRequest(
  origin: string,
  state: string,
  promptConsent = false,
): PreparedAuthorization {
  return Object.freeze({
    caseId: state === approveRequestId
      ? "M4.1-T03-OAUTH-APPROVE-CREATED"
      : state === denyRequestId
        ? "M4.1-T03-OAUTH-DENY-CREATED"
        : "M4.1-T03-OAUTH-HOST-CREATED",
    consentCaseId: state === approveRequestId
      ? "M4.1-T03-OAUTH-APPROVE-CONSENT"
      : state === denyRequestId
        ? "M4.1-T03-OAUTH-DENY-CONSENT"
        : "M4.1-T03-OAUTH-HOST-CONSENT",
    state,
    url: authorizationUrl(origin, state, promptConsent),
  });
}

const assertInvalidCredentialsAndFocus = `(() => {
  const alert = document.querySelector('[role=alert]');
  const principal = document.querySelector('input[name=principalId]');
  if (alert?.textContent !== 'INVALID_CREDENTIALS') throw new Error('wrong-password error was not visible');
  if (document.activeElement !== principal) throw new Error('wrong-password focus was not restored');
  return true;
})()`;

const assertSignInLabels = `(() => {
  const expected = [['principalId', 'Principal identifier'], ['organizationId', 'Organization identifier'], ['password', 'Password']];
  for (const [name, label] of expected) {
    const input = document.querySelector('input[name=' + name + ']');
    if (!(input instanceof HTMLInputElement) || input.labels?.[0]?.textContent?.trim() !== label) throw new Error('Sign-in accessible label was unavailable: ' + name);
  }
  return true;
})()`;

function fillCurrentTotp(mode: "enrollment" | "oauth") {
  return `(async () => {
  const storageKey = 'stage-4-1-totp-enrollment';
  const mode = ${JSON.stringify(mode)};
  const enrollment = mode === 'enrollment';
  const saved = enrollment ? null : JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
  const secret = enrollment ? document.querySelector('main > p code')?.textContent?.trim() : saved?.secret;
  const input = document.querySelector(enrollment ? 'input[name=code]' : 'input[name=verificationCode]');
  if (!secret || !(input instanceof HTMLInputElement)) throw new Error('TOTP state is unavailable');
  if (!enrollment) {
    sessionStorage.removeItem(storageKey);
    const delay = Math.max(0, (saved.counter + 1) * 30000 + 250 - Date.now());
    if (delay > 32000) throw new Error('The enrollment counter is ahead of the browser clock');
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const character of secret) bits += alphabet.indexOf(character).toString(2).padStart(5, '0');
  const keyBytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let index = 0; index < keyBytes.length; index += 1) keyBytes[index] = Number.parseInt(bits.slice(index * 8, index * 8 + 8), 2);
  const counter = Math.floor(Date.now() / 30000);
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, BigInt(counter));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  keyBytes.fill(0);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  input.value = String(binary % 1000000).padStart(6, '0');
  if (enrollment) sessionStorage.setItem(storageKey, JSON.stringify({ secret, counter }));
  return true;
})()`;
}

function fillRecoveryCode() {
  return `(() => {
    const input = document.querySelector('input[name=code]');
    const code = sessionStorage.getItem('stage-4-1-recovery-code');
    if (!code || !(input instanceof HTMLInputElement)) throw new Error('Recovery code is unavailable');
    input.value = code;
    return true;
  })()`;
}

function defaultInteractionCommands(
  origin: string,
  resetSession: PreparedCookie,
  approveAuthorization: PreparedAuthorization,
) {
  return [
    ["open", `${origin}/reserbase/auth/sign-in`],
    ["eval", assertSignInLabels],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", wrongPassword],
    ["click", "button[type=submit]"],
    ["wait", "[role=alert]"],
    ["eval", assertInvalidCredentialsAndFocus],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", password],
    ["click", "button[type=submit]"],
    ["wait", "300"],
    ["eval", `(() => { if (location.pathname !== '/') throw new Error('correct password did not sign in'); const cookies = document.cookie.split(';').map((entry) => entry.trim().split('=', 1)[0]); if (cookies.length !== 1 || cookies[0] !== '__Host-reserbase.csrf') throw new Error('Only the REST mutation proof should be script-readable'); return true; })()`],
    ["cookies", "get"],
    cookieCommands(resetSession, origin),
    ["open", `${origin}/reserbase/auth/password-reset`],
    ["eval", `(() => { const input = document.querySelector('input[name=password]'); if (!(input instanceof HTMLInputElement) || input.labels?.[0]?.textContent?.trim() !== 'New password') throw new Error('Password-reset accessible label was unavailable'); return true; })()`],
    ["fill", "input[name=password]", replacementPassword],
    ["click", "button[type=submit]"],
    ["wait", "input[name=principalId]"],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", password],
    ["click", "button[type=submit]"],
    ["wait", "[role=alert]"],
    ["eval", assertInvalidCredentialsAndFocus],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", replacementPassword],
    ["click", "button[type=submit]"],
    ["wait", "300"],
    ["open", `${origin}/reserbase/auth/totp`],
    ["click", "button[type=submit]"],
    ["wait", "input[name=code]"],
    ["eval", `(() => { const input = document.querySelector('input[name=code]'); if (!(input instanceof HTMLInputElement) || input.labels?.[0]?.textContent?.trim() !== 'Verification code') throw new Error('TOTP accessible label was unavailable'); return true; })()`],
    ["eval", fillCurrentTotp("enrollment")],
    ["click", "button[type=submit]"],
    ["wait", "#recovery-codes-title"],
    ["eval", `(() => { const codes = [...document.querySelectorAll('ol code')].map((node) => node.textContent?.trim()).filter(Boolean); if (codes.length !== 10) throw new Error('Recovery codes were not issued'); sessionStorage.setItem('stage-4-1-recovery-code', codes[0]); return true; })()`],
    ...oauthCommands(origin, approveAuthorization, "approve"),
    ["cookies", "get"],
    ["open", `${origin}/reserbase/auth/recovery`],
    ["eval", `(() => { const labels = [...document.querySelectorAll('label')].map((node) => node.textContent?.trim()); if (!labels.includes('Principal identifier') || !labels.includes('Organization identifier') || !labels.includes('Recovery code')) throw new Error('Recovery accessible labels were unavailable'); return true; })()`],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["eval", fillRecoveryCode()],
    ["click", "button[type=submit]"],
    ["wait", "input[name=password]"],
    ["eval", `(() => { if (!location.pathname.endsWith('/password-reset')) throw new Error('Recovery did not reach the scoped password reset form'); return true; })()`],
    ["fill", "input[name=password]", recoveredPassword],
    ["click", "button[type=submit]"],
    ["wait", "input[name=principalId]"],
    ["eval", `(() => { if (!location.pathname.endsWith('/sign-in')) throw new Error('Completed recovery did not return to sign-in'); return true; })()`],
    ["open", `${origin}/reserbase/auth/recovery`],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["eval", fillRecoveryCode()],
    ["click", "button[type=submit]"],
    ["wait", "[role=alert]"],
    ["eval", `(() => { if (document.querySelector('[role=alert]')?.textContent !== 'INVALID_RECOVERY_CODE') throw new Error('Recovery-code reuse was not rejected'); sessionStorage.removeItem('stage-4-1-recovery-code'); return true; })()`],
    ["open", origin],
  ] as const;
}

function oauthCommands(
  origin: string,
  prepared: PreparedAuthorization,
  decision: "approve" | "deny",
) {
  const commands: (readonly string[])[] = [
    ["open", prepared.url],
    ["wait", "input[name=principalId]"],
    ["eval", `(async () => { const id = new URL(location.href).searchParams.get('interaction'); if (!id) throw new Error('OAuth interaction identifier was unavailable'); sessionStorage.setItem('stage-4-1-completed-oauth-interaction', id); const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)))].map((value) => value.toString(16).padStart(2, '0')).join(''); return { evidence: { caseId: '${prepared.caseId}', status: 200, credentialDigest: digest } }; })()`],
    ["eval", assertSignInLabels],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", decision === "approve" ? replacementPassword : password],
    ...(decision === "approve" ? [["eval", fillCurrentTotp("oauth")]] : []),
    ["click", "button[type=submit]"],
    ["wait", "button[name=decision]"],
    ["eval", `(() => { const text = document.querySelector('main')?.textContent ?? ''; if (!text.includes('openid') || !text.includes('api:read')) throw new Error('Consent scopes were not visible'); return true; })()`],
    ["eval", `(async () => { const id = new URL(location.href).searchParams.get('interaction'); if (!id) throw new Error('Consent interaction identifier was unavailable'); sessionStorage.setItem('stage-4-1-completed-oauth-interaction', id); const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)))].map((value) => value.toString(16).padStart(2, '0')).join(''); return { evidence: { caseId: '${prepared.consentCaseId}', status: 200, credentialDigest: digest } }; })()`],
    ["click", `button[name=decision][value=${decision}]`],
    ["wait", "300"],
    ["eval", decision === "approve"
      ? `(() => { const url = new URL(location.href); if (url.pathname !== '/auth/callback' || url.searchParams.get('state') !== '${prepared.state}' || !url.searchParams.get('code') || url.searchParams.has('error')) throw new Error('Consent approval redirect was invalid'); return true; })()`
      : `(() => { const url = new URL(location.href); if (url.pathname !== '/auth/callback' || url.searchParams.get('state') !== '${prepared.state}' || url.searchParams.get('error') !== 'access_denied' || url.searchParams.has('code')) throw new Error('Consent denial redirect was invalid'); return true; })()`],
  ];
  if (decision === "approve") {
    commands.push(["eval", `(async () => { const id = sessionStorage.getItem('stage-4-1-completed-oauth-interaction'); if (!id) throw new Error('Completed interaction identifier was unavailable'); const response = await fetch('/api/reserbase/auth/interactions/consent?interaction=' + encodeURIComponent(id), { cache: 'no-store' }); if (response.status !== 400) throw new Error('Completed OAuth interaction replay was not rejected'); const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)))].map((value) => value.toString(16).padStart(2, '0')).join(''); sessionStorage.removeItem('stage-4-1-completed-oauth-interaction'); return { evidence: { caseId: 'M4.1-T03-OAUTH-REPLAY', status: response.status, credentialDigest: digest } }; })()`]);
  }
  commands.push(["open", origin]);
  return commands;
}

function hostRendererCommands(
  origin: string,
  prepared: PreparedAuthorization,
) {
  return [
    ["open", prepared.url],
    ["wait", "[data-stage-4-1-host-renderer=true]"],
    ["eval", `(async () => { const id = new URL(location.href).searchParams.get('interaction'); if (!id) throw new Error('Host OAuth interaction identifier was unavailable'); const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)))].map((value) => value.toString(16).padStart(2, '0')).join(''); return { evidence: { caseId: '${prepared.caseId}', status: 200, credentialDigest: digest } }; })()`],
    ["eval", assertSignInLabels],
    ["fill", "input[name=principalId]", principalId],
    ["fill", "input[name=organizationId]", organizationId],
    ["fill", "input[name=password]", password],
    ["click", "button[type=submit]"],
    ["wait", "button[name=decision]"],
    ["eval", `(async () => { const id = new URL(location.href).searchParams.get('interaction'); if (!id) throw new Error('Host consent interaction identifier was unavailable'); const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)))].map((value) => value.toString(16).padStart(2, '0')).join(''); return { evidence: { caseId: '${prepared.consentCaseId}', status: 200, credentialDigest: digest } }; })()`],
    ["eval", `(() => { if (!document.querySelector('[data-stage-4-1-host-renderer=true]')) throw new Error('Host renderer did not render consent'); const buttons = [...document.querySelectorAll('button[name=decision]')].map((button) => button.textContent?.trim()); if (!buttons.includes('Allow') || !buttons.includes('Deny')) throw new Error('Host consent accessible actions were unavailable'); return true; })()`],
    ["click", "button[name=decision][value=approve]"],
    ["wait", "300"],
    ["eval", `(() => { const url = new URL(location.href); if (url.pathname !== '/auth/callback' || url.searchParams.get('state') !== '${prepared.state}' || !url.searchParams.get('code')) throw new Error('Host-rendered consent did not reach the protocol result'); return true; })()`],
    ["open", origin],
  ] as const;
}

function assertPersistedIdentityState(databasePath: string) {
  const Database = referenceRequire("better-sqlite3");
  const database = new Database(databasePath, { readonly: true });
  try {
    const tableNames = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all().map((row: { name: string }) => row.name);
    const table = (suffix: string) => {
      const name = tableNames.find((candidate: string) => candidate.endsWith(suffix));
      if (name === undefined) throw new Error(`Persisted ${suffix} table was unavailable`);
      return `"${name.replaceAll('"', '""')}"`;
    };
    const sessions = database.prepare(
      `SELECT source, revoked_at FROM ${table("auth_session")}`,
    ).all() as readonly { revoked_at: string | null; source: string }[];
    const passwordSessions = sessions.filter(({ source }) => source === "PASSWORD");
    const recoverySessions = sessions.filter(({ source }) => source === "RECOVERY");
    if (
      passwordSessions.length < 5
      || passwordSessions.some(({ revoked_at: revokedAt }) => revokedAt === null)
      || recoverySessions.length !== 1
      || recoverySessions[0]?.revoked_at === null
    ) {
      throw new Error("Password recovery did not revoke the prior password and recovery sessions");
    }
    const totp = database.prepare(
      `SELECT status, revoked_at FROM ${table("principal_credential")} WHERE kind = 'TOTP'`,
    ).get() as { revoked_at: string | null; status: string } | undefined;
    if (totp?.status !== "ACTIVE" || totp.revoked_at !== null) {
      throw new Error("TOTP enrollment was not committed");
    }
    const recovery = database.prepare(
      `SELECT used_at, revoked_at FROM ${table("recovery_code")}`,
    ).all() as readonly { revoked_at: string | null; used_at: string | null }[];
    if (
      recovery.filter(({ used_at: usedAt }) => usedAt !== null).length !== 1
      || recovery.filter(({ revoked_at: revokedAt }) => revokedAt === null).length !== 10
    ) {
      throw new Error("Recovery-code consumption state was invalid");
    }
  } finally {
    database.close();
  }
}

function collectCookieRecords(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(collectCookieRecords);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const own = Array.isArray(record.cookies)
    ? record.cookies.filter((cookie): cookie is Record<string, unknown> => (
        typeof cookie === "object" && cookie !== null && !Array.isArray(cookie)
      ))
    : [];
  return [
    ...own,
    ...Object.values(record).flatMap(collectCookieRecords),
  ];
}

function assertBrowserCookieEvidence(value: unknown) {
  const cookies = collectCookieRecords(value);
  const now = Date.now() / 1_000;
  for (const [name, maximumLifetime, httpOnly] of [
    ["__Host-reserbase_csrf", 600, true],
    ["__Host-reserbase_session", 43_200, true],
    ["__Host-reserbase.csrf", 43_200, false],
    ["__Host-reserbase_totp_proof", 300, true],
  ] as const) {
    const cookie = cookies.find((candidate) => candidate.name === name);
    const expires = Number(cookie?.expires);
    if (
      cookie?.value !== "[REDACTED_COOKIE_VALUE]"
      || cookie.secure !== true
      || cookie.httpOnly !== httpOnly
      || cookie.sameSite !== "Lax"
      || cookie.path !== "/"
      || !Number.isFinite(expires)
      || expires <= now
      || expires > now + maximumLifetime + 5
    ) {
      throw new Error(`Browser ${name} attributes were invalid`);
    }
  }
  return Object.freeze({
    caseId: "M4.1-T03-COOKIE-ATTRIBUTES",
    status: 200,
  });
}

function collectSafeEvidence(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(collectSafeEvidence);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  return [
    ...(typeof record.caseId === "string" ? [record] : []),
    ...Object.values(record).flatMap(collectSafeEvidence),
  ];
}

async function assertProductionProtocolNegatives(origin: string) {
  const redirectMismatch = await fetch(authorizationUrl(
    origin,
    "stage-4-1-redirect-mismatch",
    false,
    `${origin}/auth/callback/mismatch`,
  ), { redirect: "manual" });
  if (redirectMismatch.status !== 400 || redirectMismatch.headers.has("location")) {
    throw new Error("Registered OAuth redirect mismatch was not rejected");
  }
  await redirectMismatch.body?.cancel();
  return Object.freeze([
    Object.freeze({ caseId: "M4.1-T03-REDIRECT-MISMATCH", status: 400 }),
  ]);
}

async function runDefaultRenderer() {
  await withProductionHost({
    environment: fixtureEnvironment("default"),
    packageDirectory,
    prepare: ({ databasePath }) => prepareReferenceDatabase(databasePath),
    scenario: "stage-4-identity",
  }, async (host) => {
    const resetTransaction = await preparePasswordResetTransaction(host.origin);
    const approveAuthorization = prepareAuthorizationRequest(
      host.origin,
      approveRequestId,
    );
    const denyAuthorization = prepareAuthorizationRequest(
      host.origin,
      denyRequestId,
      true,
    );
    const protocolNegativeEvidence = await assertProductionProtocolNegatives(
      host.origin,
    );
    const runSensitiveValues = Object.freeze([
      ...sensitiveValues,
      resetTransaction.cookie.value,
    ]);
    for (const path of ["sign-in", "password-reset", "totp", "recovery"]) {
      const response = await fetch(
        `${host.origin}/api/reserbase/auth/interactions/${path}`,
      );
      assertInteractionResponse(response, path);
      await response.body?.cancel();
    }
    const denyBrowser = await runAgentBrowserSmoke({
      environment: { AGENT_BROWSER_DEFAULT_TIMEOUT: "10000" },
      origin: host.origin,
      expectedSnapshotText: "Reserbase reference host",
      interactionCommands: oauthCommands(
        host.origin,
        denyAuthorization,
        "deny",
      ),
      sensitiveValues: runSensitiveValues,
      sessionPrefix: "reserbase-stage-4-oauth-deny",
    });
    const interactionBrowser = await runAgentBrowserSmoke({
      environment: { AGENT_BROWSER_DEFAULT_TIMEOUT: "40000" },
      origin: host.origin,
      expectedSnapshotText: "Reserbase reference host",
      interactionCommands: defaultInteractionCommands(
        host.origin,
        resetTransaction.cookie,
        approveAuthorization,
      ),
      sensitiveValues: runSensitiveValues,
      sessionPrefix: "reserbase-stage-4-identity",
    });
    const cookieEvidence = assertBrowserCookieEvidence(
      interactionBrowser.batch.value,
    );
    const replayEvidence = collectSafeEvidence(interactionBrowser.batch.value).find(
      ({ caseId }) => caseId === "M4.1-T03-OAUTH-REPLAY",
    );
    const approveCreatedEvidence = collectSafeEvidence(
      interactionBrowser.batch.value,
    ).find(({ caseId }) => caseId === approveAuthorization.caseId);
    const denyCreatedEvidence = collectSafeEvidence(
      denyBrowser.batch.value,
    ).find(({ caseId }) => caseId === denyAuthorization.caseId);
    const approveConsentEvidence = collectSafeEvidence(
      interactionBrowser.batch.value,
    ).find(({ caseId }) => caseId === approveAuthorization.consentCaseId);
    const denyConsentEvidence = collectSafeEvidence(
      denyBrowser.batch.value,
    ).find(({ caseId }) => caseId === denyAuthorization.consentCaseId);
    if (
      replayEvidence === undefined
      || approveCreatedEvidence === undefined
      || denyCreatedEvidence === undefined
      || approveConsentEvidence === undefined
      || denyConsentEvidence === undefined
    ) {
      throw new Error("OAuth interaction evidence was unavailable");
    }
    assertPersistedIdentityState(host.databasePath);
    const result = JSON.stringify({
      scenario: "stage-4-identity",
      renderer: "default",
      evidence: [
        resetTransaction.evidence,
        approveCreatedEvidence,
        approveConsentEvidence,
        denyCreatedEvidence,
        denyConsentEvidence,
        ...protocolNegativeEvidence,
        cookieEvidence,
        replayEvidence,
        {
          caseId: "M4.1-T03-ACTUAL-EXPIRED-HTTP",
          status: 400,
          testId: "packages/server/test/interaction-routes.integration.test.ts > authentication interaction routes > rejects an actual expired provider interaction through the HTTP boundary",
        },
      ],
      sessions: [
        interactionBrowser.session,
        denyBrowser.session,
      ],
      origin: interactionBrowser.origin,
      snapshots: [
        interactionBrowser.snapshot,
        denyBrowser.snapshot,
      ],
      console: [
        interactionBrowser.console,
        denyBrowser.console,
      ],
      pageErrors: [
        interactionBrowser.pageErrors,
        denyBrowser.pageErrors,
      ],
      close: [
        interactionBrowser.close.value,
        denyBrowser.close.value,
      ],
    });
    if (runSensitiveValues.some((secret) => result.includes(secret))) {
      throw new Error("Browser evidence exposed a fixture secret");
    }
    console.log(result);
  });
}

async function runHostRenderer() {
  await withProductionHost({
    buildCommand: { command: process.execPath, args: ["--eval", "process.exit(0)"] },
    environment: fixtureEnvironment("host"),
    packageDirectory,
    prepare: ({ databasePath }) => prepareReferenceDatabase(databasePath),
    scenario: "stage-4-identity-host-renderer",
  }, async (host) => {
    const prepared = prepareAuthorizationRequest(
      host.origin,
      "stage-4-1-host-renderer",
    );
    const runSensitiveValues = sensitiveValues;
    const browser = await runAgentBrowserSmoke({
      environment: { AGENT_BROWSER_DEFAULT_TIMEOUT: "10000" },
      origin: host.origin,
      expectedSnapshotText: "Reserbase reference host",
      interactionCommands: hostRendererCommands(host.origin, prepared),
      sensitiveValues: runSensitiveValues,
      sessionPrefix: "reserbase-stage-4-identity-host",
    });
    const result = JSON.stringify({
      scenario: "stage-4-identity",
      renderer: "host",
      evidence: collectSafeEvidence(browser.batch.value).filter(
        ({ caseId }) => (
          caseId === prepared.caseId || caseId === prepared.consentCaseId
        ),
      ),
      session: browser.session,
      origin: browser.origin,
      snapshot: browser.snapshot,
      console: browser.console,
      pageErrors: browser.pageErrors,
      close: browser.close.value,
    });
    if (runSensitiveValues.some((secret) => result.includes(secret))) {
      throw new Error("Host-rendered browser evidence exposed a fixture secret");
    }
    console.log(result);
  });
}

try {
  await runDefaultRenderer();
  await runHostRenderer();
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  throw new Error(redact(message));
}
