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
  type PublicBookingPartySizeCommand,
  type PublicOperationDefinition,
  type PublicOperationHandler,
} from "@reserbase/server";

import { createMuseumFixture, type MuseumFixture } from "./fixture.js";

const organizationId = "organization-a";
const fixtureKey = Symbol.for("@reserbase/example-museum/browser-fixtures/0.0.0");
const globals = globalThis as typeof globalThis & { [key: symbol]: unknown };

type ExampleRole = "CUSTOMER" | "MANAGER";
type ExampleHandler = (
  context: TrustedOrganizationContext,
  argument?: unknown,
) => Promise<ApplicationResult>;
type MutableCoreOperationServices = {
  -readonly [OperationId in CoreOperationId]: CoreOperationServices[OperationId];
};

export const museumAuthAdapter = Object.freeze({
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
  const scenarioId = /^mu-\d{2}/.exec(id)?.[0] ?? id;
  const fixtures = (globals[fixtureKey] ??= new Map<string, Promise<MuseumFixture>>()) as Map<
    string,
    Promise<MuseumFixture>
  >;
  const existing = fixtures.get(scenarioId);
  if (existing !== undefined) return existing;
  const created = createMuseumFixture();
  fixtures.set(scenarioId, created);
  return created;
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

function flexibleTime(id: string) {
  if (id === "mu-03-later") return "11:00";
  if (id === "mu-04-invalid") return "08:00";
  return "10:00";
}

function createServices(): CoreOperationServices {
  const services = Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => (
    [operationId, unavailable]
  ))) as unknown as MutableCoreOperationServices;

  services["booking.create"] = operation(async (_context, input) => {
    const value = input as PublicBookingCreateCommand;
    const museum = await fixture(value.idempotencyKey);
    if (value.idempotencyKey === "mu-01-competition") {
      const attempts = await museum.competeFixedFinite([
        { bookingId: "mu-01-party-three", quantity: 3 },
        { bookingId: "mu-01-party-two", quantity: 2 },
      ]);
      return result("CREATED", {
        committed: attempts.filter(({ status }) => status === "fulfilled").length,
        rejected: attempts.filter(({ status }) => status === "rejected").length,
        occurrence: await museum.occurrenceState("fixed-finite"),
      });
    }
    const payload = value.serviceOfferingId === "fixed-finite-offering"
      ? await museum.reserveFixed("finite", value.idempotencyKey, value.partySize)
      : value.serviceOfferingId === "fixed-unlimited-offering"
        ? await museum.reserveFixed("unlimited", value.idempotencyKey, value.partySize)
        : value.serviceOfferingId === "flexible-finite-offering"
          ? await museum.reserveFlexible(
              "finite",
              value.idempotencyKey,
              value.partySize,
              flexibleTime(value.idempotencyKey),
            )
          : value.serviceOfferingId === "flexible-unlimited-offering"
            ? await museum.reserveFlexible(
                "unlimited",
                value.idempotencyKey,
                value.partySize,
                flexibleTime(value.idempotencyKey),
              )
            : (() => {
                throw new StableError(
                  "SERVICE_OFFERING_NOT_FOUND",
                  "The admission offering was not found.",
                );
              })();
    return result("CREATED", payload);
  });
  services["booking.read"] = operation(async (_context, bookingId) => (
    result(
      "VALUE",
      await (await fixture(String(bookingId))).bookingState(String(bookingId)),
    )
  ));
  services["occurrence.read"] = operation(async (_context, occurrenceId) => {
    const id = String(occurrenceId);
    const scenarioId = id.startsWith("mu-") ? id : `mu-01-${id}`;
    return result("VALUE", await (await fixture(scenarioId)).occurrenceState(
      id.startsWith("mu-") ? id.slice(6) : id,
    ));
  });
  services["booking.changePartySize"] = operation(async (_context, input) => {
    const value = input as PublicBookingPartySizeCommand;
    const museum = await fixture(value.bookingId);
    await museum.changeFixedPartySize(value.bookingId, value.partySize);
    return result("VALUE", await museum.bookingState(value.bookingId));
  });

  return Object.freeze(services);
}

export const museumOperations = createAuthorizedCoreOperationServices({
  authorization,
  services: createServices(),
});
