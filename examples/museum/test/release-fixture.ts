import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  CORE_PUBLIC_PERMISSION_IDS,
  createOfferingAssignmentPolicy,
  createOrganizationOperationScope,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import { createExampleProductionHost } from "@reserbase/example-shared";
import { REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID } from "@reserbase/server";
import type { ReleaseScenarioContext } from "@reserbase/testing";
import {
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
  readDatabaseTime,
} from "@reserbase/typeorm";

import { admissionProducts, museumOrganizationId, museumScopeNodeId } from "../src/admission.ts";

const actors = {
  visitor: "museum-visitor",
  companion: "museum-companion",
  manager: "museum-manager",
} as const;

export type MuseumActor = keyof typeof actors;

const weekday = [1, 2, 3, 4, 5, 6, 7] as const;
export const museumApi = "/api/reserbase/v1";

export async function prepareMuseum(context: ReleaseScenarioContext) {
  const host = createExampleProductionHost({ scenario: "museum", env: context.env });
  try {
    return await seedMuseum(host);
  } catch (error) {
    if (host.dataSource.isInitialized) await host.dataSource.destroy();
    throw error;
  }
}

async function seedMuseum(host: ReturnType<typeof createExampleProductionHost>) {
  const dataSource = await host.migrateDataSource();
  const tenancy = createTypeOrmTenancyRepositories(dataSource);
  const organizationId = museumOrganizationId;
  const manager = requireOrganizationContext({
    organizationId,
    principal: { kind: "principal", principalId: actors.manager },
    locale: "en",
    timeZone: "UTC",
    permissions: [],
    requestId: "museum-installation",
  });
  await tenancy.systemOrganizations.insert({
    organizationId,
    displayName: "City museum",
    state: "ACTIVE",
  });
  const sessions = {} as Record<MuseumActor, string>;
  for (const [role, principalId] of Object.entries({
    ...actors, worker: REFERENCE_DELIVERY_SERVICE_PRINCIPAL_ID,
  })) {
    await host.authAdapter.identity.createUser({ principalId });
    await tenancy.memberships.insert(manager, {
      membershipId: principalId,
      principalId,
      assignedScopeNodeIds: [],
      permissionIds: CORE_PUBLIC_PERMISSION_IDS,
      roles: role === "manager" || role === "worker" ? ["ORG_ADMIN"] : ["CUSTOMER"],
      state: "ACTIVE",
    });
    if (role !== "worker") {
      const session = await host.authAdapter.identity.issueSession({
        principalId, organizationId, expiresInSeconds: 3_600, permissionVersion: 0, source: "PASSWORD",
      });
      sessions[role as MuseumActor] = session.token;
    }
  }
  await tenancy.scopeHierarchy.createScope(manager, {
    scopeNodeId: museumScopeNodeId,
    kind: "LOCATION",
    parentScopeNodeId: null,
    displayName: "Main museum",
    state: "ACTIVE",
  });
  const serviceId = "museum-admission";
  await tenancy.services.insert(manager, {
    serviceId, displayName: "Museum admission", state: "ACTIVE",
  });
  const databaseTime = await readDatabaseTime(dataSource.manager);
  const localDate = (days: number) => new Date(databaseTime.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const date = localDate(7);
  const schedules = createTypeOrmScheduleRepository(dataSource);
  const requirements = createTypeOrmResourceRequirementRepository(dataSource);
  const occurrences = createTypeOrmPublicOccurrenceRepository(dataSource);
  const scope = createOrganizationOperationScope(manager);
  const schedule = createSchedule({
    timeZone: "UTC",
    rules: [{ weekdays: weekday, intervals: [{ startTime: "00:00", endTime: "23:59" }] }],
    exceptions: [],
    startIncrementMinutes: 60,
    duration: { kind: "FIXED", minutes: 60 },
    setupBufferMinutes: 0,
    cleanupBufferMinutes: 0,
    leadTimeMinutes: 0,
    bookingHorizonMinutes: 43_200,
  });
  const gallerySchedule = createSchedule({
    ...schedule,
    rules: [{ weekdays: weekday, intervals: [{ startTime: "10:00", endTime: "14:00" }] }],
  });
  const guidedSchedule = createSchedule({
    ...gallerySchedule, startIncrementMinutes: 15, cleanupBufferMinutes: 15,
  });
  for (const product of admissionProducts) {
    await tenancy.serviceOfferings.insert(manager, {
      serviceOfferingId: product.id, serviceId, scopeNodeId: museumScopeNodeId,
      displayName: product.label, inventoryMode: product.fixed ? "FIXED_OCCURRENCE" : "ON_DEMAND",
      ownership: { kind: "ORGANIZATION" },
      visibility: "ORGANIZATION",
      priceDefinition: product.id === "paid-exhibition" ? { amountMinor: 800, currency: "USD" } : null,
      state: "ACTIVE",
    });
    await schedules.replace(manager, createScheduleOwnerReference({ kind: "OFFERING", ownerId: product.id }),
      product.fixed ? schedule : product.id === "guided-entry" ? guidedSchedule : gallerySchedule);
    const owner = { organizationId, serviceOfferingId: product.id };
    if (product.fixed) {
      const unlimited = product.id === "open-gallery-tour";
      const insertOccurrence = (occurrenceId: string, occurrenceDate: string, hour: number) => occurrences.insert(scope, {
        occurrenceId,
        serviceOfferingId: product.id,
        scopeNodeId: museumScopeNodeId,
        timeZone: "UTC",
        startInstant: `${occurrenceDate}T${hour}:00:00.000Z`,
        endInstant: `${occurrenceDate}T${hour + 1}:00:00.000Z`,
        capacityState: unlimited ? "UNLIMITED" : "FINITE",
        capacity: unlimited ? null : product.id === "paid-exhibition" ? 2 : 4,
      });
      await insertOccurrence(product.id, date, 10);
      if (product.id === "scheduled-visit") await insertOccurrence("scheduled-visit-later", date, 12);
      if (unlimited) await insertOccurrence("open-gallery-tour-future", localDate(60), 10);
      continue;
    }
    const resourceId = product.id + "-gate";
    const unlimited = product.id === "open-gallery-entry";
    await tenancy.resources.insert(manager, {
      resourceId, primaryScopeNodeId: museumScopeNodeId, additionalScopeNodeIds: [],
      displayName: product.label + " admission resource",
      capacity: unlimited ? { state: "UNLIMITED" } : { state: "VALUE", value: 3 },
      ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
    });
    await schedules.replace(manager, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }),
      product.id === "guided-entry" ? guidedSchedule : gallerySchedule);
    const gateRequirement = createResourceRequirement({
      ...owner, resourceRequirementId: product.id + "-requirement", targetKind: "RESOURCE",
      targetId: resourceId, resourceCount: 1, capacityUnitsPerResource: 1,
      capacityUnitBasis: "PER_PARTICIPANT",
      customerSelectionAllowed: true, deferredPoolCapacity: null, eligibleResourceIds: [],
    });
    const galleryRequirements = [gateRequirement];
    if (product.id === "gallery-entry") {
      const scanner = "gallery-entry-scanner";
      await tenancy.resources.insert(manager, {
        resourceId: scanner, primaryScopeNodeId: museumScopeNodeId, additionalScopeNodeIds: [],
        displayName: "Ticket scanner", capacity: { state: "UNLIMITED" },
        ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
      });
      await schedules.replace(manager, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: scanner }),
        gallerySchedule);
      galleryRequirements.push(createResourceRequirement({
        ...owner, resourceRequirementId: scanner, targetKind: "RESOURCE",
        targetId: scanner, resourceCount: 1, capacityUnitsPerResource: 1,
        customerSelectionAllowed: true, deferredPoolCapacity: null, eligibleResourceIds: [],
      }));
    }
    await requirements.replace(manager, createOfferingAssignmentPolicy({
      ...owner, assignmentPolicy: "ASSIGN_AT_HOLD",
    }), galleryRequirements);
  }
  for (const [policyKey, value] of [
    ["payment", { required: true, requirementId: "museum-payment", timing: "BEFORE_APPROVAL" }],
    ["approval", { required: true, requirementId: "museum-approval" }],
    ["holdMinutes", 10],
    ["refundPolicy", { mode: "FULL_OR_PARTIAL" }],
  ] as const) {
    await tenancy.policyAssignments.put(manager, {
      owner: { organizationId, kind: "OFFERING", ownerId: "paid-exhibition" },
      policyKey, value: { state: "VALUE", value },
    });
  }
  return { date, dataSource, host, manager, sessions };
}

const prepared = new WeakMap<ReleaseScenarioContext, Awaited<ReturnType<typeof prepareMuseum>>>();
export async function prepareMuseumRelease(context: ReleaseScenarioContext) {
  prepared.set(context, await prepareMuseum(context));
}
export function preparedMuseum(context: ReleaseScenarioContext) {
  const fixture = prepared.get(context);
  assert(fixture, "Museum release fixture is required");
  return fixture;
}
export async function cleanupMuseumRelease(context: ReleaseScenarioContext) {
  const fixture = prepared.get(context);
  try {
    if (fixture?.dataSource.isInitialized) await fixture.dataSource.destroy();
  } finally {
    prepared.delete(context);
  }
}

export const museumCsrf = "museum-acceptance-csrf";

export function museumHeaders(context: ReleaseScenarioContext, actor: MuseumActor = "visitor", origin = context.origin) {
  const session = preparedMuseum(context).sessions[actor];
  return {
    "x-organization-id": museumOrganizationId,
    origin,
    "x-csrf-token": museumCsrf,
    cookie: `__Host-reserbase_session=${session}; __Host-reserbase.csrf=${museumCsrf}`,
  };
}

export async function museumRequest(
  context: ReleaseScenarioContext,
  path: string,
  options: Readonly<{
    actor?: MuseumActor;
    origin?: string;
    method?: string;
    body?: object;
    key?: string;
  }> = {},
) {
  const origin = options.origin ?? context.origin;
  const headers = new Headers(museumHeaders(context, options.actor, origin));
  if (options.body !== undefined) headers.set("content-type", "application/json");
  if (options.method !== undefined && options.method !== "GET") {
    headers.set("idempotency-key", options.key ?? randomUUID());
  }
  const response = await fetch(origin + museumApi + path, {
    method: options.method ?? "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, body: await response.json() };
}

export function fixedAdmission(serviceOfferingId: string, partySize: number, occurrenceId = serviceOfferingId) {
  return {
    serviceOfferingId,
    requestedTime: { kind: "FIXED_OCCURRENCE" as const, occurrenceId },
    partySize, participantIds: [], resourceSelections: [],
  };
}

export function flexibleAdmission(serviceOfferingId: string, partySize: number, date: string, time: number | string) {
  const startInstant = `${date}T${typeof time === "number" ? String(time).padStart(2, "0") + ":00" : time}:00.000Z`;
  return {
    serviceOfferingId,
    requestedTime: {
      kind: "ON_DEMAND" as const,
      startInstant,
      endInstant: new Date(Date.parse(startInstant) + 3_600_000).toISOString(),
      timeZone: "UTC",
    },
    partySize, participantIds: [], resourceSelections: [],
  };
}

export async function runMuseumJob(context: ReleaseScenarioContext, jobId: string) {
  const { host } = preparedMuseum(context);
  assert(host.server.jobExecution, "The museum host must configure bounded delivery jobs");
  const result = await host.server.jobExecution.runOnce({
    kind: "DELIVERY_OUTBOX", jobId, batchSize: 100, attemptLimit: 8,
    deadlineMilliseconds: 5_000, leaseDurationSeconds: 30, leaseOwner: randomUUID(),
  });
  assert.equal(result.kind, "DELIVERY_OUTBOX");
  return result;
}
