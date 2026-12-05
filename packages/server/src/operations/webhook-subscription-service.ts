import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  StableError,
  WEBHOOK_PUBLIC_EVENT_TYPES,
  createAuditAppendInput,
  requireIdentifier,
  type AuditStore,
  type TrustedOrganizationContext,
  type WebhookSecretReference,
  type WebhookSecretStore,
  type WebhookSubscription,
  type WebhookSubscriptionManagementStore,
  type WebhookSubscriptionView,
  type OutboxStore,
} from "@reserbase/core";

import { createOneTimeSecretIssuance } from "./one-time-secret-result.js";
import {
  operationResult,
  organizationScope,
  type OrganizationMutationSupport,
} from "./operation-service-support.js";

const PUBLIC_WEBHOOK_EVENTS = new Set<string>(WEBHOOK_PUBLIC_EVENT_TYPES);

function identifier(value: unknown, label: string) {
  try {
    const accepted = requireIdentifier(value);
    if (Array.from(accepted).length > 64) throw new TypeError();
    return accepted;
  } catch {
    throw new StableError("VALIDATION_FAILED", `${label} is invalid.`);
  }
}

function eventTypes(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new StableError("VALIDATION_FAILED", "Webhook event selection is invalid.");
  }
  const accepted = value.map((entry) => {
    if (typeof entry !== "string" || !PUBLIC_WEBHOOK_EVENTS.has(entry)) {
      throw new StableError(
        "VALIDATION_FAILED",
        "Webhook event selection contains a non-public event.",
      );
    }
    return entry;
  });
  if (new Set(accepted).size !== accepted.length) {
    throw new StableError(
      "VALIDATION_FAILED",
      "Webhook event selection contains a duplicate event.",
    );
  }
  return Object.freeze([...accepted].sort());
}

function endpointUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2_048) {
    throw new StableError("VALIDATION_FAILED", "Webhook endpoint URL is invalid.");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new StableError("VALIDATION_FAILED", "Webhook endpoint URL is invalid.");
  }
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hostname === ""
    || parsed.hash !== ""
  ) throw new StableError("VALIDATION_FAILED", "Webhook endpoint URL is invalid.");
  return parsed.href;
}

function publicView(subscription: WebhookSubscription): WebhookSubscriptionView {
  return Object.freeze({
    organizationId: subscription.organizationId,
    subscriptionId: subscription.subscriptionId,
    endpointUrl: subscription.endpointUrl,
    eventTypes: Object.freeze([...subscription.eventTypes]),
    state: subscription.state,
    signingVersion: subscription.currentSecret.version,
    previousSigningValidUntil: subscription.previousSecretValidUntil,
    createdAt: subscription.createdAt,
    updatedAt: subscription.updatedAt,
    disabledAt: subscription.disabledAt,
  });
}

function noIdempotencyKey(value: unknown) {
  if (
    typeof value === "object"
    && value !== null
    && Object.hasOwn(value, "idempotencyKey")
  ) {
    throw new StableError(
      "IDEMPOTENCY_NOT_SUPPORTED",
      "This one-time secret operation does not support idempotency.",
    );
  }
}

function inputRecord(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StableError("VALIDATION_FAILED", "Webhook operation input is invalid.");
  }
  return value as Readonly<Record<string, unknown>>;
}

function idempotencyKey(value: unknown, required = false) {
  if (value === undefined && !required) return undefined;
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Array.from(value).length > 512
  ) {
    throw new StableError(
      required ? "IDEMPOTENCY_KEY_REQUIRED" : "VALIDATION_FAILED",
      required
        ? "An idempotency key is required."
        : "The idempotency key is invalid.",
    );
  }
  return value.normalize("NFC").trim();
}

function testEventId(
  organizationId: string,
  subscriptionId: string,
  key: string,
) {
  const hash = createHash("sha256");
  for (const part of [
    "reserbase:webhook-test-event:v1",
    organizationId,
    subscriptionId,
    key,
  ]) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    hash.update(length).update(bytes);
  }
  return hash.digest("hex");
}

function overlapSeconds(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 60 || (value as number) > 86_400) {
    throw new StableError(
      "VALIDATION_FAILED",
      "Webhook signing secret overlap must be between 60 and 86400 seconds.",
    );
  }
  return value as number;
}

function signingSecret(generate: () => string) {
  const value = generate();
  if (
    typeof value !== "string"
    || !/^whsec_[A-Za-z0-9_-]{43,128}$/u.test(value)
  ) throw new TypeError("Webhook secret generator returned an invalid value.");
  return value;
}

async function issuanceAudit(
  audit: AuditStore,
  context: TrustedOrganizationContext,
  action: string,
  operationId: "webhookSubscription.create" | "webhookSubscription.rotate",
  subscriptionId: string,
) {
  await audit.append(context, createAuditAppendInput({
    auditEntryId: randomUUID(),
    action,
    target: { type: "webhook-subscription", id: subscriptionId },
    changeSummary: { operationId },
  }));
}

async function removeStoredSecret(
  secrets: WebhookSecretStore,
  organizationId: string,
  reference: Readonly<{ reference: string; keyId: string }>,
) {
  try {
    await secrets.remove({
      organizationId,
      reference: reference.reference,
      keyId: reference.keyId,
    });
  } catch {
    // The original mutation error remains authoritative. SecretStore
    // implementations must make removal idempotent and monitor orphan cleanup.
  }
}

export interface WebhookTestEnqueuer {
  enqueue(input: Readonly<{
    context: TrustedOrganizationContext;
    eventId: string;
    subscriptionId: string;
  }>): Promise<Readonly<{ eventId: string; subscriptionId: string }>>;
}

export function createWebhookTestEnqueuer(config: Readonly<{
  outbox: Pick<OutboxStore, "append">;
  attemptLimit?: number;
}>): WebhookTestEnqueuer {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.outbox?.append !== "function"
    || (
      config.attemptLimit !== undefined
      && (
        !Number.isSafeInteger(config.attemptLimit)
        || config.attemptLimit < 1
        || config.attemptLimit > 100
      )
    )
  ) throw new TypeError("Webhook test enqueuer configuration is invalid.");
  const attemptLimit = config.attemptLimit ?? 5;
  return Object.freeze<WebhookTestEnqueuer>({
    async enqueue(input) {
      const record = await config.outbox.append({
        schemaVersion: 1,
        eventId: identifier(input.eventId, "Webhook test event identifier"),
        eventType: "webhook.test",
        scope: {
          kind: "ORGANIZATION",
          organizationId: input.context.organizationId,
        },
        aggregate: {
          type: "webhook-subscription",
          id: identifier(
            input.subscriptionId,
            "Webhook subscription identifier",
          ),
        },
        payload: { subscriptionId: input.subscriptionId },
        jobId: "delivery.booking-domain-event",
        attemptLimit,
      });
      return Object.freeze({
        eventId: record.eventId,
        subscriptionId: input.subscriptionId,
      });
    },
  });
}

export interface WebhookSubscriptionOperationServices {
  readonly webhookSubscription: Readonly<{
    create(
      context: TrustedOrganizationContext,
      input: unknown,
    ): Promise<ReturnType<typeof createOneTimeSecretIssuance>>;
    read(context: TrustedOrganizationContext, subscriptionId: string): Promise<ReturnType<typeof operationResult>>;
    update(context: TrustedOrganizationContext, input: unknown): Promise<ReturnType<typeof operationResult>>;
    disable(context: TrustedOrganizationContext, input: unknown): Promise<ReturnType<typeof operationResult>>;
    rotate(
      context: TrustedOrganizationContext,
      input: unknown,
    ): Promise<ReturnType<typeof createOneTimeSecretIssuance>>;
    test(context: TrustedOrganizationContext, input: unknown): Promise<ReturnType<typeof operationResult>>;
    inspect(context: TrustedOrganizationContext, subscriptionId: string): Promise<ReturnType<typeof operationResult>>;
  }>;
}

type WebhookIssuanceRepository = Pick<WebhookSubscriptionManagementStore, "create" | "rotateSecret">;

type WebhookIssuanceTransaction = <T>(operation: (stores: Readonly<{
  repository: WebhookIssuanceRepository;
  audit: AuditStore;
}>) => Promise<T>) => Promise<T>;

export function createWebhookSubscriptionOperationServices(config: Readonly<{
  repository: WebhookSubscriptionManagementStore;
  secrets: WebhookSecretStore;
  issuanceTransaction: WebhookIssuanceTransaction;
  mutations: OrganizationMutationSupport;
  tests: WebhookTestEnqueuer;
  generateSecret?: () => string;
  clock?: () => Date;
}>): WebhookSubscriptionOperationServices {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.repository?.create !== "function"
    || typeof config.repository?.findById !== "function"
    || typeof config.repository?.update !== "function"
    || typeof config.repository?.disable !== "function"
    || typeof config.repository?.rotateSecret !== "function"
    || typeof config.repository?.inspect !== "function"
    || typeof config.secrets?.store !== "function"
    || typeof config.secrets?.remove !== "function"
    || typeof config.issuanceTransaction !== "function"
    || typeof config.mutations?.execute !== "function"
    || typeof config.tests?.enqueue !== "function"
    || (config.generateSecret !== undefined && typeof config.generateSecret !== "function")
    || (config.clock !== undefined && typeof config.clock !== "function")
  ) throw new TypeError("Webhook subscription service configuration is invalid.");
  const generateSecret = config.generateSecret
    ?? (() => `whsec_${randomBytes(32).toString("base64url")}`);
  const clock = config.clock ?? (() => new Date());

  async function commitIssuance(
    context: TrustedOrganizationContext,
    input: Readonly<{
      subscriptionId: string;
      reference: WebhookSecretReference;
      operationId: "webhookSubscription.create" | "webhookSubscription.rotate";
      action: string;
    }>,
    mutate: (repository: WebhookIssuanceRepository) => Promise<WebhookSubscription>,
  ) {
    let wroteAudit = false;
    try {
      return await config.issuanceTransaction(async ({ repository, audit }) => {
        const subscription = await mutate(repository);
        await issuanceAudit(audit, context, input.action, input.operationId, input.subscriptionId);
        wroteAudit = true;
        return subscription;
      });
    } catch (error) {
      let possiblyCommitted = wroteAudit;
      if (possiblyCommitted) {
        try {
          const subscription = await config.repository.findById(
            organizationScope(context),
            input.subscriptionId,
          );
          possiblyCommitted = [subscription?.currentSecret, subscription?.previousSecret]
            .some((stored) => stored?.reference === input.reference.reference
              && stored.keyId === input.reference.keyId);
        } catch {
          // A failed commit acknowledgement can leave a live reference.
        }
      }
      if (!possiblyCommitted) {
        await removeStoredSecret(config.secrets, context.organizationId, input.reference);
      }
      throw error;
    }
  }


  return Object.freeze({
    webhookSubscription: Object.freeze({
      async create(context: TrustedOrganizationContext, supplied: unknown) {
        noIdempotencyKey(supplied);
        const input = inputRecord(supplied);
        const subscriptionId = identifier(
          input.subscriptionId,
          "Webhook subscription identifier",
        );
        const endpoint = endpointUrl(input.endpointUrl);
        const selectedEvents = eventTypes(input.eventTypes);
        const secret = signingSecret(generateSecret);
        const stored = await config.secrets.store({
          organizationId: context.organizationId,
          subscriptionId,
          version: 1,
          secret,
        });
        const created = await commitIssuance(context, {
          subscriptionId,
          reference: stored,
          action: "webhook.subscription.created",
          operationId: "webhookSubscription.create",
        }, (repository) => repository.create(organizationScope(context), {
          subscriptionId,
          endpointUrl: endpoint,
          eventTypes: selectedEvents,
          currentSecret: stored,
        }));
        return createOneTimeSecretIssuance({
          resource: publicView(created),
          secret,
        });
      },

      async read(context: TrustedOrganizationContext, suppliedId: string) {
        const subscriptionId = identifier(
          suppliedId,
          "Webhook subscription identifier",
        );
        const found = await config.repository.findById(
          organizationScope(context),
          subscriptionId,
        );
        if (found === null) throw new StableError(
          "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
          "The webhook subscription was not found.",
        );
        return operationResult("VALUE", publicView(found));
      },

      async update(context: TrustedOrganizationContext, supplied: unknown) {
        const input = inputRecord(supplied);
        const subscriptionId = identifier(
          input.subscriptionId,
          "Webhook subscription identifier",
        );
        return config.mutations.execute(context, {
          operationId: "webhookSubscription.update",
          idempotencyKey: idempotencyKey(input.idempotencyKey),
          requestValue: input,
          action: "webhook.subscription.updated",
          target: { type: "webhook-subscription", id: subscriptionId },
          category: "VALUE",
          run: async () => publicView(await config.repository.update(
            organizationScope(context),
            {
              subscriptionId,
              endpointUrl: endpointUrl(input.endpointUrl),
              eventTypes: eventTypes(input.eventTypes),
            },
          )),
        });
      },

      async disable(context: TrustedOrganizationContext, supplied: unknown) {
        const input = inputRecord(supplied);
        const subscriptionId = identifier(
          input.subscriptionId,
          "Webhook subscription identifier",
        );
        return config.mutations.execute(context, {
          operationId: "webhookSubscription.disable",
          idempotencyKey: idempotencyKey(input.idempotencyKey),
          requestValue: input,
          action: "webhook.subscription.disabled",
          target: { type: "webhook-subscription", id: subscriptionId },
          category: "EMPTY",
          run: async () => publicView(await config.repository.disable(
            organizationScope(context),
            subscriptionId,
          )),
        });
      },

      async rotate(context: TrustedOrganizationContext, supplied: unknown) {
        noIdempotencyKey(supplied);
        const input = inputRecord(supplied);
        const subscriptionId = identifier(
          input.subscriptionId,
          "Webhook subscription identifier",
        );
        const current = await config.repository.findById(
          organizationScope(context),
          subscriptionId,
        );
        if (current === null || current.state !== "ACTIVE") throw new StableError(
          "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
          "The webhook subscription was not found.",
        );
        const seconds = overlapSeconds(input.overlapSeconds);
        const now = clock();
        if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
          throw new TypeError("Webhook service clock returned an invalid time.");
        }
        const secret = signingSecret(generateSecret);
        const stored = await config.secrets.store({
          organizationId: context.organizationId,
          subscriptionId,
          version: current.currentSecret.version + 1,
          secret,
        });
        const rotated = await commitIssuance(context, {
          subscriptionId,
          reference: stored,
          action: "webhook.subscription.secret-rotated",
          operationId: "webhookSubscription.rotate",
        }, (repository) => repository.rotateSecret(organizationScope(context), {
          subscriptionId,
          secret: stored,
          previousSecretValidUntil: new Date(
            now.getTime() + seconds * 1_000,
          ).toISOString(),
        }));
        return createOneTimeSecretIssuance({
          resource: publicView(rotated),
          secret,
        });
      },

      async test(context: TrustedOrganizationContext, supplied: unknown) {
        const input = inputRecord(supplied);
        const subscriptionId = identifier(
          input.subscriptionId,
          "Webhook subscription identifier",
        );
        const key = idempotencyKey(input.idempotencyKey, true)!;
        return config.mutations.execute(context, {
          operationId: "webhookSubscription.test",
          idempotencyKey: key,
          requestValue: input,
          action: "webhook.subscription.test-requested",
          target: { type: "webhook-subscription", id: subscriptionId },
          category: "ACCEPTED",
          run: async () => {
            const found = await config.repository.findById(
              organizationScope(context),
              subscriptionId,
            );
            if (found === null || found.state !== "ACTIVE") throw new StableError(
              "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
              "The webhook subscription was not found.",
            );
            return config.tests.enqueue({
              context,
              eventId: testEventId(
                context.organizationId,
                subscriptionId,
                key,
              ),
              subscriptionId,
            });
          },
        });
      },

      async inspect(context: TrustedOrganizationContext, suppliedId: string) {
        const subscriptionId = identifier(
          suppliedId,
          "Webhook subscription identifier",
        );
        return operationResult("VALUE", await config.repository.inspect(
          organizationScope(context),
          subscriptionId,
        ));
      },
    }),
  });
}
