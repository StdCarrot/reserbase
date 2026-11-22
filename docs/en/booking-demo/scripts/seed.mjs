import {
  createOrganizationOperationScope, createSchedule, createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmPublicOccurrenceRepository, createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories, readDatabaseTime,
} from "@reserbase/typeorm";
import {
  createDataSource, createIdentity, demoPassword, occurrenceId, offeringId,
  organizationId, permissionIds, principalId,
} from "../lib/demo.mjs";

const password = demoPassword();
const source = createDataSource();
const identity = createIdentity(source);
const principal = { kind: "principal", principalId };
const context = requireOrganizationContext({
  organizationId, principal, permissions: [], requestId: crypto.randomUUID(),
  locale: "en", timeZone: "UTC",
});
await source.initialize();
try {
  const tenancy = createTypeOrmTenancyRepositories(source);
  await tenancy.systemOrganizations.insert({ organizationId, state: "ACTIVE", displayName: "Booking Demo" });
  await identity.createUser({ principalId });
  await identity.setPassword({ principalId, password });
  await tenancy.memberships.insert(context, {
    membershipId: "demo-membership", principalId, permissionIds, assignedScopeNodeIds: [],
    roles: ["CUSTOMER"], state: "ACTIVE",
  });
  const scopeNodeId = "demo-location";
  const serviceId = "demo-service";
  await tenancy.scopeHierarchy.createScope(context, {
    scopeNodeId, parentScopeNodeId: null, kind: "LOCATION", displayName: "Demo museum", state: "ACTIVE",
  });
  await tenancy.services.insert(context, { serviceId, displayName: "Guided tours", state: "ACTIVE" });
  await tenancy.serviceOfferings.insert(context, {
    serviceOfferingId: offeringId, serviceId, scopeNodeId, displayName: "Guided tour",
    inventoryMode: "FIXED_OCCURRENCE", visibility: "ORGANIZATION", state: "ACTIVE",
    ownership: { kind: "ORGANIZATION" }, priceDefinition: null,
  });
  await createTypeOrmScheduleRepository(source).replace(
    context, createScheduleOwnerReference({ kind: "OFFERING", ownerId: offeringId }),
    createSchedule({
      timeZone: "UTC", rules: [], exceptions: [], startIncrementMinutes: 60,
      duration: { kind: "FIXED", minutes: 60 }, setupBufferMinutes: 0, cleanupBufferMinutes: 0,
      leadTimeMinutes: 0, bookingHorizonMinutes: 43200,
    }),
  );
  const date = await readDatabaseTime(source.manager);
  date.setUTCDate(date.getUTCDate() + 1);
  const day = date.toISOString().slice(0, 10);
  const scope = createOrganizationOperationScope(context);
  const occurrences = createTypeOrmPublicOccurrenceRepository(source);
  await occurrences.insert(scope, {
    occurrenceId, serviceOfferingId: offeringId, scopeNodeId,
    startInstant: `${day}T09:00:00.000Z`, endInstant: `${day}T10:00:00.000Z`,
    timeZone: "UTC", capacityState: "FINITE", capacity: 1,
  });
  console.log(`Seeded one bookable tour for ${day} (UTC).`);
} finally {
  await source.destroy();
}
