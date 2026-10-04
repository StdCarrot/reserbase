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
  type PublicBookingApproveCommand,
  type PublicBookingAssignCommand,
  type PublicBookingCreateCommand,
  type PublicOperationDefinition,
  type PublicOperationHandler,
} from "@reserbase/server";

import { createSalonFixture, type SalonFixture } from "./fixture.js";

const organizationId = "organization-a";
const fixtureKey = Symbol.for("@reserbase/example-salon/browser-fixture/0.0.0");
const globals = globalThis as typeof globalThis & { [key: symbol]: unknown };

type ExampleRole = "CUSTOMER" | "EMPLOYEE" | "MANAGER";
type ExampleHandler = (
  context: TrustedOrganizationContext,
  argument?: unknown,
) => Promise<ApplicationResult>;
type MutableCoreOperationServices = {
  -readonly [OperationId in CoreOperationId]: CoreOperationServices[OperationId];
};

function roleFromRequest(request: Request): ExampleRole {
  const supplied = request.headers.get("x-example-role")?.toUpperCase();
  return supplied === "EMPLOYEE" || supplied === "MANAGER"
    ? supplied
    : "CUSTOMER";
}

function principalId(role: ExampleRole) {
  return role.toLowerCase();
}

export const salonAuthAdapter = Object.freeze({
  managementCapabilities: Object.freeze([]),
  async resolve(request: Request) {
    const role = roleFromRequest(request);
    return Object.freeze({
      principal: Object.freeze({
        kind: "principal" as const,
        principalId: principalId(role),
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
  const id = context.principal.kind === "principal"
    ? context.principal.principalId
    : "customer";
  return id === "manager" ? "MANAGER" : id === "employee" ? "EMPLOYEE" : "CUSTOMER";
}

function authorityMatches(
  authority: PublicAuthorityRequirement,
  role: ExampleRole,
) {
  if (authority.kind === "SYSTEM") return false;
  if (authority.kind === "OWNERSHIP") return role !== "EMPLOYEE";
  if (authority.kind === "RESOURCE" && role === "EMPLOYEE") return false;
  return authority.roles.includes(role);
}

export const salonAuthorization = Object.freeze<PublicAuthorizationService>({
  async authorize(context, definitionInput) {
    const trusted = requireOrganizationContext(context);
    const definition = definitionInput as PublicOperationDefinition;
    const permissions = new Set(context.permissions.map(({ permissionId }) => permissionId));
    const role = roleFromContext(trusted);
    const allowed = definition.authorization.alternatives.some((alternative) => (
      alternative.permissionIds.every((permissionId) => permissions.has(permissionId))
      && authorityMatches(alternative.authority, role)
    ));
    if (!allowed) {
      throw new StableError(
        "AUTHORIZATION_DENIED",
        "The public operation is not authorized.",
      );
    }
    return createOrganizationOperationScope(trusted);
  },
});

function fixture(bookingId: string) {
  const scenarioId = /^sa-\d{2}/.exec(bookingId)?.[0] ?? bookingId;
  const fixtures = (globals[fixtureKey] ??= new Map<string, Promise<SalonFixture>>()) as Map<
    string,
    Promise<SalonFixture>
  >;
  const existing = fixtures.get(scenarioId);
  if (existing !== undefined) return existing;
  const created = createSalonFixture();
  fixtures.set(scenarioId, created);
  return created;
}

function result(category: "VALUE" | "CREATED", payload: unknown) {
  return createApplicationResult({ category, payload });
}

function operation(handler: ExampleHandler): PublicOperationHandler {
  return handler as unknown as PublicOperationHandler;
}

function command<T>(value: unknown): T {
  return value as T;
}

const unavailable = operation(async () => {
  throw new StableError(
    "EXAMPLE_OPERATION_NOT_AVAILABLE",
    "This example does not compose that public operation.",
  );
});

function createServices(): CoreOperationServices {
  const services = Object.fromEntries(CORE_OPERATION_IDS.map((operationId) => (
    [operationId, unavailable]
  ))) as unknown as MutableCoreOperationServices;

  services["booking.create"] = operation(async (_context, input) => {
    const value = command<PublicBookingCreateCommand>(input);
    const salon = await fixture(value.idempotencyKey);
    const payload = value.serviceOfferingId === "salon-selected"
      ? await salon.reserveSelected(value.idempotencyKey)
      : value.serviceOfferingId === "salon-automatic"
        ? await salon.reserveAutomatic(value.idempotencyKey)
        : value.serviceOfferingId === "salon-deferred"
          ? await salon.submitDeferred(value.idempotencyKey)
          : value.serviceOfferingId === "salon-manual"
            ? await salon.submitManual(value.idempotencyKey)
            : (() => {
                throw new StableError(
                  "SERVICE_OFFERING_NOT_FOUND",
                  "The salon offering was not found.",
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
  services["booking.approve"] = operation(async (_context, input) => {
    const value = command<PublicBookingApproveCommand>(input);
    return result(
      "VALUE",
      await (await fixture(value.bookingId)).approveDeferred(value.bookingId),
    );
  });
  services["booking.assign"] = operation(async (context, input) => {
    const value = command<PublicBookingAssignCommand>(input);
    const actor = roleFromContext(context) === "MANAGER" ? "manager" : "employee";
    return result(
      "VALUE",
      await (await fixture(value.bookingId)).assignManual(actor, value.bookingId),
    );
  });

  return Object.freeze(services);
}

export const salonOperations = createAuthorizedCoreOperationServices({
  authorization: salonAuthorization,
  services: createServices(),
});
