import {
  CORE_PUBLIC_PERMISSION_IDS,
  StableError,
  createApplicationResult,
  createOrganizationOperationScope,
  requireOrganizationContext,
  type ApplicationResult,
  type AuthAdapter,
  type PublicAuthorityRequirement,
  type TrustedOrganizationContext,
} from "@reserbase/core";
import {
  CORE_OPERATION_IDS,
  createAuthorizedCoreOperationServices,
  type CoreOperationId,
  type CoreOperationServices,
  type PublicAuthorizationService,
  type PublicBookingCreateCommand,
  type PublicBookingSeriesCreateCommand,
  type PublicOperationDefinition,
  type PublicOperationHandler,
} from "@reserbase/server";

import { createAcademyFixture, type AcademyFixture } from "./fixture.js";

const organizationId = "organization-a";
const fixtureKey = Symbol.for("@reserbase/example-academy/browser-fixtures/0.0.0");
const stateKey = Symbol.for("@reserbase/example-academy/browser-state/0.0.0");
const editKey = Symbol.for("@reserbase/example-academy/browser-edit/0.0.0");
const globals = globalThis as typeof globalThis & { [key: symbol]: unknown };

type ExampleRole = "CUSTOMER" | "MANAGER";
type ExampleHandler = (
  context: TrustedOrganizationContext,
  argument?: unknown,
) => Promise<ApplicationResult>;
type MutableCoreOperationServices = {
  -readonly [OperationId in CoreOperationId]: CoreOperationServices[OperationId];
};

export const academyAuthAdapter = Object.freeze({
  managementCapabilities: Object.freeze([]),
  async resolve(request: Request) {
    const role = request.headers.get("x-example-role") === "manager"
      ? "MANAGER" as const
      : "CUSTOMER" as const;
    return Object.freeze({
      principal: Object.freeze({
        kind: "principal" as const,
        principalId: role.toLowerCase(),
      }),
      organizationId,
      permissions: Object.freeze(CORE_PUBLIC_PERMISSION_IDS.map((permissionId) => (
        Object.freeze({ permissionId })
      ))),
    });
  },
  async revokeSession() {},
}) satisfies AuthAdapter;

function roleFromContext(context: TrustedOrganizationContext): ExampleRole {
  return context.principal.kind === "principal"
    && context.principal.principalId === "manager"
    ? "MANAGER"
    : "CUSTOMER";
}

function authorityMatches(
  authority: PublicAuthorityRequirement,
  role: ExampleRole,
) {
  if (authority.kind === "SYSTEM") return false;
  if (authority.kind === "OWNERSHIP") return true;
  return authority.roles.includes(role);
}

const authorization = Object.freeze<PublicAuthorizationService>({
  async authorize(context, definitionInput) {
    const trusted = requireOrganizationContext(context);
    const definition = definitionInput as PublicOperationDefinition;
    const role = roleFromContext(trusted);
    const permissions = new Set(context.permissions.map(({ permissionId }) => permissionId));
    if (!definition.authorization.alternatives.some((alternative) => (
      alternative.permissionIds.every((permissionId) => permissions.has(permissionId))
      && authorityMatches(alternative.authority, role)
    ))) {
      throw new StableError(
        "AUTHORIZATION_DENIED",
        "The public operation is not authorized.",
      );
    }
    return createOrganizationOperationScope(trusted);
  },
});

function fixture(id: string) {
  const scenarioId = /^ac-\d{2}/.exec(id)?.[0] ?? id;
  const fixtures = (globals[fixtureKey] ??= new Map<string, Promise<AcademyFixture>>()) as Map<
    string,
    Promise<AcademyFixture>
  >;
  const existing = fixtures.get(scenarioId);
  if (existing !== undefined) return existing;
  const created = createAcademyFixture();
  fixtures.set(scenarioId, created);
  return created;
}

function states() {
  return (globals[stateKey] ??= new Map<string, unknown>()) as Map<string, unknown>;
}

function result(category: "VALUE" | "CREATED", payload: unknown) {
  return createApplicationResult({ category, payload });
}

function operation(handler: ExampleHandler): PublicOperationHandler {
  return handler as unknown as PublicOperationHandler;
}

const unavailable = operation(async () => {
  throw new StableError(
    "EXAMPLE_OPERATION_NOT_AVAILABLE",
    "This example does not compose that public operation.",
  );
});

async function editEvidence() {
  const existing = globals[editKey];
  if (existing !== undefined) return existing as Promise<Awaited<ReturnType<AcademyFixture["editSeriesEvidence"]>>>;
  const created = (await fixture("ac-05")).editSeriesEvidence().then((evidence) => {
    states().set("ac-05-occurrence", evidence.occurrenceReplacement);
    states().set("ac-05-forward", evidence.forwardSplit);
    states().set("ac-05-whole", evidence.wholeEdit);
    return evidence;
  });
  globals[editKey] = created;
  return created;
}

function createServices(): CoreOperationServices {
  const services = Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => (
    [operationId, unavailable]
  ))) as unknown as MutableCoreOperationServices;

  services["booking.create"] = operation(async (_context, input) => {
    const value = input as PublicBookingCreateCommand;
    const academy = await fixture(value.idempotencyKey);
    if (value.serviceOfferingId === "other-offering") {
      await academy.enrollOtherOrganization(
        value.requestedTime.kind === "FIXED_OCCURRENCE"
          ? value.requestedTime.occurrenceId
          : "other-occurrence",
      );
    }
    const subject = value.serviceOfferingId === "science-offering" ? "science" : "math";
    const occurrenceId = value.requestedTime.kind === "FIXED_OCCURRENCE"
      ? value.requestedTime.occurrenceId
      : "math-occurrence-1";
    const payload = await academy.enrollOne(
      subject,
      occurrenceId,
      value.idempotencyKey,
    );
    states().set(value.idempotencyKey, payload);
    return result("CREATED", payload);
  });
  services["booking.read"] = operation(async (_context, bookingId) => {
    const payload = states().get(String(bookingId));
    if (payload === undefined) {
      throw new StableError("BOOKING_NOT_FOUND", "The enrollment was not found.");
    }
    return result("VALUE", payload);
  });
  services["bookingSeries.create"] = operation(async (_context, input) => {
    const value = input as PublicBookingSeriesCreateCommand;
    const academy = await fixture(value.idempotencyKey);
    if (value.idempotencyKey === "ac-02-conflict") {
      await academy.createConflictingSeries(value.idempotencyKey);
    }
    const payload = await academy.createWeeklySeries(value.idempotencyKey);
    states().set(value.idempotencyKey, payload);
    return result("CREATED", payload);
  });
  services["bookingSeries.read"] = operation(async (_context, bookingSeriesId) => {
    const id = String(bookingSeriesId);
    const payload = states().get(id)
      ?? await (await fixture(id)).seriesFragments(id);
    return result("VALUE", payload);
  });
  services["schedule.replace"] = operation(async () => {
    const payload = await (await fixture("ac-03")).scheduleExceptionEvidence();
    states().set("ac-03-schedule", payload);
    return result("VALUE", payload);
  });
  services["schedule.read"] = operation(async () => {
    const payload = states().get("ac-03-schedule");
    if (payload === undefined) {
      throw new StableError("SCHEDULE_NOT_FOUND", "The schedule evidence was not found.");
    }
    return result("VALUE", payload);
  });
  services["bookingSeries.editOccurrence"] = operation(async () => (
    result("VALUE", (await editEvidence()).occurrenceReplacement)
  ));
  services["bookingSeries.splitForward"] = operation(async () => (
    result("VALUE", (await editEvidence()).forwardSplit)
  ));
  services["bookingSeries.editWhole"] = operation(async () => (
    result("VALUE", (await editEvidence()).wholeEdit)
  ));

  return Object.freeze(services);
}

export const academyOperations = createAuthorizedCoreOperationServices({
  authorization,
  services: createServices(),
});
