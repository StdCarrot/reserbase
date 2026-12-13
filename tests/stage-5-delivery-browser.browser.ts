import { createAdminPublicClient } from "../packages/admin/dist/index.js";
import {
  createReferencePaymentWebhookSecret,
} from "../packages/server/dist/index.js";
import {
  runAgentBrowserSmoke,
  startOwnedProcess,
  usingOwnedProcess,
} from "../packages/testing/dist/index.js";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  STAGE_5_1_REQUIRED_BROWSER_CASE_IDS,
} from "../scripts/verify-stage-5.mjs";
import {
  STAGE_5_DELIVERY_BROWSER_FIXTURE,
  readStage5DeliveryBrowserDurableState,
  seedStage5DeliveryBrowserFixture,
} from "./stage-5-delivery-browser-fixture.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const packageDirectory = join(repositoryRoot, "apps", "reference-next");

async function availablePort() {
  const server = createServer();
  return new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("Stage 5 browser port allocation failed."));
        return;
      }
      server.close((error) => (
        error === undefined ? resolvePort(address.port) : reject(error)
      ));
    });
  });
}

type BrowserCommand = string[];

function formSelector(operationId: string) {
  return `form[aria-labelledby="admin-form-${operationId.replaceAll(".", "-")}-title"]`;
}

function querySelector(operationId: string) {
  return `form[aria-labelledby="admin-query-${operationId.replaceAll(".", "-")}-title"]`;
}

function openPage(commands: BrowserCommand[], origin: string, page: string) {
  commands.push(["open", `${origin}/admin/reserbase/${page}`], ["wait", "300"]);
}

function fillForm(
  commands: BrowserCommand[],
  operationId: string,
  values: Readonly<Record<string, string>>,
) {
  const form = formSelector(operationId);
  commands.push(["wait", form]);
  for (const [name, value] of Object.entries(values)) {
    commands.push(["fill", `${form} [name="${name}"]`, value]);
  }
  commands.push(["click", `${form} button[type="submit"]`], ["wait", "500"]);
}

function fillQuery(
  commands: BrowserCommand[],
  operationId: string,
  values: Readonly<Record<string, string>>,
) {
  const form = querySelector(operationId);
  commands.push(["wait", form]);
  for (const [name, value] of Object.entries(values)) {
    commands.push(["fill", `${form} [name="${name}"]`, value]);
  }
  commands.push(["click", `${form} button[type="submit"]`], ["wait", "500"]);
}

function evidence(caseId: string, expression: string): BrowserCommand {
  return [
    "eval",
    `(() => ({ evidence: { caseId: ${JSON.stringify(caseId)}, status: (${expression}) ? 200 : 500 } }))()`,
  ];
}

function sessionCookie(
  token: string,
  origin: string,
): BrowserCommand {
  return [
    "cookies",
    "set",
    "__Host-reserbase_session",
    token,
    "--url",
    origin,
    "--httpOnly",
    "--secure",
    "--path",
    "/",
    "--sameSite",
    "Lax",
  ];
}

function csrfCookie(token: string, origin: string): BrowserCommand {
  return [
    "cookies",
    "set",
    "__Host-reserbase.csrf",
    token,
    "--url",
    origin,
    "--secure",
    "--path",
    "/",
    "--sameSite",
    "Lax",
  ];
}

function createBrowserCommands(input: Readonly<{
  administratorSessionToken: string;
  csrfToken: string;
  origin: string;
  paymentIntentId: string;
  readOnlyCsrfToken: string;
  readOnlySessionToken: string;
  refundIntentId: string;
}>) {
  const fixture = STAGE_5_DELIVERY_BROWSER_FIXTURE;
  const commands: BrowserCommand[] = [
    sessionCookie(input.administratorSessionToken, input.origin),
    csrfCookie(input.csrfToken, input.origin),
  ];

  openPage(commands, input.origin, "waitlists");
  commands.push(["eval", `(() => {
    const names = document.cookie.split(';').map((entry) => entry.trim().split('=', 1)[0]);
    if (!names.includes('__Host-reserbase.csrf') || names.includes('__Host-reserbase_session')) {
      throw new Error('The REST proof must be readable and the session must be HttpOnly');
    }
    return true;
  })()`]);
  fillForm(commands, "waitlist.promote", {
    waitlistEntryId: fixture.waitlistEntryId,
  });
  commands.push(["wait", "1000"], [
    "eval",
    `(() => ({ evidence: { caseId: "WAITLIST-PROMOTE", status: document.body.innerText.includes(${JSON.stringify(fixture.waitlistEntryId)}) && document.body.innerText.includes('"state": "PROMOTED"') ? 200 : 500 } }))()`,
  ]);

  openPage(commands, input.origin, "notification-templates");
  fillForm(commands, "notificationTemplate.put", {
    templateId: fixture.notificationTemplateId,
    eventType: "booking.created",
    locale: "en",
    revision: "2",
    lifecycleState: "ACTIVE",
    subject: "Stage 5 booking created",
    text: "Booking {{bookingId}} was created.",
    html: "null",
  });
  commands.push(evidence(
    "NOTIFICATION-PUT",
    `document.body.innerText.includes(${JSON.stringify(fixture.notificationTemplateId)}) && document.body.innerText.includes('"revision": 2')`,
  ));
  fillForm(commands, "notificationTemplate.disable", {
    templateId: fixture.notificationTemplateId,
  });
  openPage(commands, input.origin, "notification-templates");
  commands.push(evidence(
    "NOTIFICATION-DISABLE",
    "document.body.innerText.includes('\"lifecycleState\": \"INACTIVE\"')",
  ));

  openPage(commands, input.origin, "webhooks");
  fillForm(commands, "webhookSubscription.create", {
    subscriptionId: fixture.webhookSubscriptionId,
    endpointUrl: "https://hooks.example.test/stage-five",
    eventTypes: '["booking.created"]',
  });
  commands.push([
    "eval",
    `(() => {
      const node = document.querySelector('[data-reserbase-one-time-secret="true"]');
      const value = node === null ? null : JSON.parse(node.textContent ?? "null");
      const secret = value?.secret;
      if (typeof secret === "string") sessionStorage.setItem("stage5CreateSecret", secret);
      return { evidence: { caseId: "WEBHOOK-CREATE", status: typeof secret === "string" && value.resource.signingVersion === 1 ? 200 : 500 } };
    })()`,
  ]);
  fillQuery(commands, "webhookSubscription.read", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  commands.push(evidence(
    "WEBHOOK-READ-SECRET-SAFE",
    "document.body.innerText.includes('\"state\": \"ACTIVE\"') && !document.body.innerText.includes(sessionStorage.getItem('stage5CreateSecret') ?? '__missing__') && document.querySelector('[data-reserbase-one-time-secret]') === null",
  ));
  fillQuery(commands, "webhookSubscription.inspect", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  commands.push(evidence(
    "WEBHOOK-INSPECT",
    "document.querySelector('pre')?.innerText.trim() === '[]'",
  ));
  fillForm(commands, "webhookSubscription.rotate", {
    subscriptionId: fixture.webhookSubscriptionId,
    overlapSeconds: "300",
  });
  commands.push([
    "eval",
    `(() => {
      const node = document.querySelector('[data-reserbase-one-time-secret="true"]');
      const value = node === null ? null : JSON.parse(node.textContent ?? "null");
      const secret = value?.secret;
      const created = sessionStorage.getItem("stage5CreateSecret");
      if (typeof secret === "string") sessionStorage.setItem("stage5RotateSecret", secret);
      const overlap = Date.parse(value?.resource.previousSigningValidUntil ?? "");
      return { evidence: { caseId: "WEBHOOK-ROTATE", status: typeof secret === "string" && secret !== created && value.resource.signingVersion === 2 && overlap > Date.now() ? 200 : 500 } };
    })()`,
  ]);
  fillQuery(commands, "webhookSubscription.read", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  commands.push(evidence(
    "WEBHOOK-ROTATE-SECRET-SAFE",
    "!document.body.innerText.includes(sessionStorage.getItem('stage5CreateSecret') ?? '__missing__') && !document.body.innerText.includes(sessionStorage.getItem('stage5RotateSecret') ?? '__missing__') && document.querySelector('[data-reserbase-one-time-secret]') === null",
  ));
  fillForm(commands, "webhookSubscription.test", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  commands.push(evidence(
    "WEBHOOK-TEST",
    `document.body.innerText.includes(${JSON.stringify(fixture.webhookSubscriptionId)}) && document.body.innerText.includes('"eventId"')`,
  ));
  fillForm(commands, "webhookSubscription.disable", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  fillQuery(commands, "webhookSubscription.read", {
    subscriptionId: fixture.webhookSubscriptionId,
  });
  commands.push(evidence(
    "WEBHOOK-DISABLE",
    "document.body.innerText.includes('\"state\": \"DISABLED\"') && document.body.innerText.includes('\"previousSigningValidUntil\": null')",
  ));

  openPage(commands, input.origin, "payments");
  fillForm(commands, "paymentIntent.reconcile", {
    paymentIntentId: input.paymentIntentId,
  });
  commands.push(evidence(
    "PAYMENT-RECONCILE",
    `document.body.innerText.includes(${JSON.stringify(input.paymentIntentId)}) && document.body.innerText.includes('"state": "CAPTURED"')`,
  ));

  openPage(commands, input.origin, "refunds");
  fillForm(commands, "refundIntent.reconcile", {
    refundIntentId: input.refundIntentId,
  });
  commands.push(evidence(
    "REFUND-RECONCILE",
    `document.body.innerText.includes(${JSON.stringify(input.refundIntentId)}) && document.body.innerText.includes('"state": "DISPATCH_PENDING"')`,
  ));

  openPage(commands, input.origin, "provider-state");
  commands.push(evidence(
    "PROVIDER-STATE",
    "document.body.innerText.includes('payment.reference') && document.body.innerText.includes('SMTP_NOT_CONFIGURED') && !/password|secret|token/i.test(document.querySelector('pre')?.innerText ?? '')",
  ));

  openPage(commands, input.origin, "dead-letters");
  const replayForm = 'form[aria-labelledby="admin-form-dead-letter-replay-title"]';
  commands.push(
    ["fill", `${replayForm} [name="eventId"]`, fixture.deadLetterEventId],
    ["check", `${replayForm} [name="confirmed"]`],
    ["click", `${replayForm} button[type="submit"]`],
    ["wait", "500"],
    evidence(
      "DEAD-LETTER-REPLAY",
      "document.body.innerText.includes('\"state\": \"AVAILABLE\"')",
    ),
  );

  commands.push(
    sessionCookie(input.readOnlySessionToken, input.origin),
    csrfCookie(input.readOnlyCsrfToken, input.origin),
  );
  openPage(commands, input.origin, "webhooks");
  commands.push(evidence(
    "READ-ONLY-WEBHOOK",
    `document.querySelector(${JSON.stringify(querySelector("webhookSubscription.read"))}) !== null && document.querySelector(${JSON.stringify(formSelector("webhookSubscription.create"))}) === null && document.querySelector(${JSON.stringify(formSelector("webhookSubscription.rotate"))}) === null`,
  ));
  openPage(commands, input.origin, "notification-templates");
  commands.push(evidence(
    "READ-ONLY-NOTIFICATION",
    `document.querySelector(${JSON.stringify(formSelector("notificationTemplate.put"))}) === null && document.querySelector(${JSON.stringify(formSelector("notificationTemplate.disable"))}) === null`,
  ));
  openPage(commands, input.origin, "payments");
  commands.push(evidence(
    "READ-ONLY-PAYMENT-FILTERED",
    `document.querySelector(${JSON.stringify(formSelector("paymentIntent.reconcile"))}) === null && document.querySelector('a[href="/admin/reserbase/payments"]') === null`,
  ));
  openPage(commands, input.origin, "dead-letters");
  commands.push(evidence(
    "READ-ONLY-DEAD-LETTER",
    `document.querySelector(${JSON.stringify(replayForm)}) === null`,
  ));
  return commands;
}

function authenticatedFetch(sessionToken: string) {
  return (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers = new Headers(request.headers);
    headers.set("cookie", `__Host-reserbase_session=${sessionToken}`);
    return fetch(new Request(request, { headers }));
  };
}

async function observePublicState(input: Readonly<{
  administratorSessionToken: string;
  csrfToken: string;
  origin: string;
}>) {
  const fixture = STAGE_5_DELIVERY_BROWSER_FIXTURE;
  const client = createAdminPublicClient({
    apiBaseUrl: `${input.origin}/api/reserbase/v1`,
    organizationId: fixture.organizationId,
    csrfToken: input.csrfToken,
    fetch: authenticatedFetch(input.administratorSessionToken),
  });
  const [waitlist, templates, webhook, inspected, providers, deadLetters] =
    await Promise.all([
      client.query("waitlist.listManaged"),
      client.query("notificationTemplate.list"),
      client.query("webhookSubscription.read", {
        path: { subscriptionId: fixture.webhookSubscriptionId },
      }),
      client.query("webhookSubscription.inspect", {
        path: { subscriptionId: fixture.webhookSubscriptionId },
      }),
      client.query("providerState.list"),
      client.query("deadLetter.list"),
    ]);
  const serialized = JSON.stringify({
    waitlist,
    templates,
    webhook,
    inspected,
    providers,
    deadLetters,
  });
  if (
    !serialized.includes(fixture.waitlistEntryId)
    || !serialized.includes('"state":"PROMOTED"')
    || !serialized.includes(fixture.notificationTemplateId)
    || !serialized.includes('"lifecycleState":"INACTIVE"')
    || !serialized.includes(fixture.webhookSubscriptionId)
    || !serialized.includes('"signingVersion":2')
    || !serialized.includes('"state":"DISABLED"')
    || !serialized.includes("payment.reference")
    || serialized.includes(fixture.deadLetterEventId)
    || /password|secretReference|currentSecret|previousSecret|leaseToken/iu.test(
      serialized,
    )
  ) {
    throw new Error(`Stage 5 public delivery state is incomplete: ${serialized}`);
  }
}

async function enqueueVerifiedPaymentCallback(input: Readonly<{
  credentialProtectionKey: Uint8Array;
  origin: string;
  paymentIntentId: string;
}>) {
  const event = Object.freeze({
    amountMinor: 2_500,
    currency: "USD",
    eventId: "stage-five-browser-payment-callback",
    intentKind: "PAYMENT",
    kind: "CAPTURED",
    organizationId: STAGE_5_DELIVERY_BROWSER_FIXTURE.organizationId,
    providerReference: "stage-five-browser-provider-payment",
    providerSequence: 2,
    reserbaseIntentId: input.paymentIntentId,
  });
  const body = Buffer.from(JSON.stringify(event));
  const signature = createHmac(
    "sha256",
    createReferencePaymentWebhookSecret(input.credentialProtectionKey),
  ).update(body).digest("hex");
  const response = await fetch(
    `${input.origin}/api/reserbase/payments/callback`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-reserbase-payment-signature": signature,
      },
      body,
    },
  );
  const result = await response.json() as Readonly<{
    eventId?: string;
    state?: string;
  }>;
  if (
    response.status !== 202
    || result.eventId !== event.eventId
    || result.state !== "AVAILABLE"
  ) {
    throw new Error("Stage 5 verified payment callback was not queued.");
  }
}

const temporaryDirectory = await mkdtemp(
  join(tmpdir(), "reserbase-stage-five-browser-"),
);
const databasePath = join(temporaryDirectory, "delivery.sqlite");
const credentialProtectionKey = randomBytes(32);
const csrfToken = randomBytes(32).toString("base64url");
const readOnlyCsrfToken = randomBytes(32).toString("base64url");
const seeded = await seedStage5DeliveryBrowserFixture(
  databasePath,
  credentialProtectionKey,
);
const port = await availablePort();
const origin = `http://127.0.0.1:${port}`;
const child = await startOwnedProcess({
  command: "pnpm",
  args: ["start", "--hostname", "127.0.0.1", "--port", String(port)],
  cwd: packageDirectory,
  environment: {
    ...process.env,
    NEXT_TELEMETRY_DISABLED: "1",
    RESERBASE_CREDENTIAL_PROTECTION_KEY: Buffer.from(
      credentialProtectionKey,
    ).toString("base64url"),
    RESERBASE_DATABASE_PATH: databasePath,
    RESERBASE_PUBLIC_ORIGIN: origin,
  },
  listenerPaths: [origin],
});

try {
  await usingOwnedProcess(child, async () => {
    await child.waitUntilReady(async (signal) => {
      try {
        const response = await fetch(`${origin}/api/reserbase/health/live`, { signal });
        await response.body?.cancel();
        return response.ok;
      } catch {
        return false;
      }
    }, {
      description: "Stage 5 reference production host",
      timeoutMs: 30_000,
    });
    const browser = await runAgentBrowserSmoke({
      origin,
      expectedSnapshotText: "Dead letters",
      sessionPrefix: "reserbase-stage-five-delivery",
      environment: {
        ...process.env,
        AGENT_BROWSER_DEFAULT_TIMEOUT: "5000",
      },
      sensitiveValues: [
        seeded.administratorSessionToken,
        seeded.readOnlySessionToken,
        csrfToken,
        readOnlyCsrfToken,
      ],
      interactionCommands: createBrowserCommands({
        ...seeded,
        csrfToken,
        readOnlyCsrfToken,
        origin,
      }),
    });
    const browserOutput = JSON.stringify(browser.batch.value);
    for (const caseId of STAGE_5_1_REQUIRED_BROWSER_CASE_IDS) {
      if (!browserOutput.includes(`"caseId":"${caseId}","status":200`)) {
        const failed = Array.isArray(browser.batch.value)
          ? browser.batch.value.find((entry) => (
              JSON.stringify(entry).includes(`"caseId":"${caseId}"`)
            ))
          : undefined;
        throw new Error(
          `Stage 5 browser case ${caseId} did not pass: ${JSON.stringify(failed)}`,
        );
      }
    }
    await enqueueVerifiedPaymentCallback({
      credentialProtectionKey,
      origin,
      paymentIntentId: seeded.paymentIntentId,
    });
    await observePublicState({
      administratorSessionToken: seeded.administratorSessionToken,
      csrfToken,
      origin,
    });
  });

  const durable = await readStage5DeliveryBrowserDurableState(databasePath, {
    paymentIntentId: seeded.paymentIntentId,
    refundIntentId: seeded.refundIntentId,
  });
  const requiredAuditActions = [
    "waitlist.promoted",
    "notification_template.put",
    "notification_template.disabled",
    "webhook.subscription.created",
    "webhook.subscription.secret-rotated",
    "webhook.subscription.test-requested",
    "webhook.subscription.disabled",
    "payment.reconciliation.requested",
    "refund.reconciliation.requested",
    "dead_letter.replayed",
  ];
  if (
    durable.waitlist.state !== "PROMOTED"
    || durable.occurrence.capacity !== 1
    || durable.occurrence.reservedQuantity !== 1
    || durable.promotedBookings.length !== 1
    || durable.promotedBookings[0]?.createdByPrincipalId !== STAGE_5_DELIVERY_BROWSER_FIXTURE.waitlistParticipantPrincipalId
    || durable.promotedBookings[0]?.status !== "CONFIRMED"
    || durable.promotedBookings[0]?.partySize !== 1
    || durable.promotedBookings[0]?.metadata.waitlistEntryId
      !== STAGE_5_DELIVERY_BROWSER_FIXTURE.waitlistEntryId
    || durable.template.revision !== 3
    || durable.template.lifecycleState !== "INACTIVE"
    || durable.webhook.state !== "DISABLED"
    || durable.webhook.currentSecretVersion !== 2
    || durable.webhook.previousSecretVersion !== null
    || durable.webhook.hasPreviousSecretReference
    || durable.webhook.queuedRetirementCount !== 2
    || durable.webhook.retainsQueuedSecretReference
    || durable.payment.state !== "CAPTURED"
    || durable.refund.state !== "DISPATCH_PENDING"
    || durable.deadLetter.state !== "AVAILABLE"
    || durable.deadLetter.cycleAttemptCount !== 0
    || durable.deadLetter.leaseOwner !== null
    || durable.deadLetter.leaseToken !== null
    || !durable.outbox.some(({ eventType, aggregateId }) => (
      eventType === "webhook.test"
      && aggregateId === STAGE_5_DELIVERY_BROWSER_FIXTURE.webhookSubscriptionId
    ))
    || !durable.outbox.some(({ aggregateId }) => (
      aggregateId === seeded.paymentIntentId
    ))
    || !durable.outbox.some(({ aggregateId }) => (
      aggregateId === seeded.refundIntentId
    ))
    || !durable.outbox.some(({ eventType }) => (
      eventType === "payment-provider.callback-received"
    ))
    || requiredAuditActions.some((action) => (
      !durable.auditActions.includes(action)
    ))
  ) {
    throw new Error(
      `Stage 5 durable delivery state is incomplete: ${JSON.stringify(durable)}`,
    );
  }
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

process.stdout.write(
  `Stage 5 delivery administration browser verification passed (${STAGE_5_1_REQUIRED_BROWSER_CASE_IDS.length} flows) with agent-browser.\n`,
);
