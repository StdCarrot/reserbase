import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { createDefaultIdentityService } from "@reserbase/auth";
import {
  CORE_PUBLIC_PERMISSION_IDS, createOfferingAssignmentPolicy, createResourceRequirement,
  createSchedule, createScheduleOwnerReference, requireOrganizationContext,
} from "@reserbase/core";
import {
  createDatabaseNamespace, createReserbaseDataSourceConfiguration,
  createTypeOrmResourceRequirementRepository, createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories, readDatabaseTime,
} from "@reserbase/typeorm";
import { DataSource } from "typeorm";

export type BenchmarkVariant = "room" | "museum";
export type BookingTarget = Readonly<{
  group: number;
  variant: BenchmarkVariant;
  targetKey: string;
  occurrenceId: string | null;
  day: string;
  start: string;
  end: string;
}>;

const variants = ["room", "museum"] as const;
const memberCount = 48;
const dayMilliseconds = 86_400_000;
const horizonMinutes = 45 * 24 * 60;
const range = (count: number) => Array.from({ length: count }, (_, index) => index);

export const model = {
  room: { organizationId: "benchmark-meeting-rooms", label: "Meeting rooms", contention: "meeting-room-reservations", independent: "meeting-room-reading-room" },
  museum: { organizationId: "benchmark-museum", label: "Museum", contention: "museum-ticketed-exhibition", independent: "museum-collection-tour" },
} as const;

export interface BenchmarkDataset {
  readonly anchorDate: string;
  readonly groups: readonly BookingTarget[];
  readonly sessions: Readonly<Record<BenchmarkVariant, readonly string[]>>;
  readonly counts: Readonly<Record<string, number>>;
}

export function datasetPath() {
  const value = process.env.RESERBASE_BENCHMARK_DATASET;
  assert(value?.startsWith("/"), "An absolute benchmark dataset path is required");
  return value;
}

export async function loadDataset(): Promise<BenchmarkDataset> {
  return JSON.parse(await readFile(datasetPath(), "utf8")) as BenchmarkDataset;
}

export function createBenchmarkDataSource() {
  const { RESERBASE_DATABASE_DIALECT: dialect, RESERBASE_DATABASE_URL: url,
    RESERBASE_DATABASE_NAMESPACE: name } = process.env;
  assert(dialect === "postgres" || dialect === "mysql");
  assert(url && name);
  const namespace = dialect === "postgres"
    ? createDatabaseNamespace({ dialect, schema: name })
    : createDatabaseNamespace({ dialect, tablePrefix: name });
  return new DataSource({
    ...createReserbaseDataSourceConfiguration(namespace),
    migrationsTableName: `${name}_migrations`,
    type: dialect, url, poolSize: 10,
  });
}

function iso(date: Date, day: number, hour: number) {
  const time = new Date(Date.parse(date.toISOString().slice(0, 10)) + day * dayMilliseconds);
  time.setUTCHours(hour, 0, 0, 0);
  return time.toISOString();
}

function targetSchedule(anchor: Date, count: number): readonly BookingTarget[] {
  return range(count).map((group) => {
    const variant = variants[group % 2]!;
    const index = Math.floor(group / 2);
    const start = iso(anchor, Math.floor(index / 2), 9 + index % 2);
    const end = iso(anchor, Math.floor(index / 2), 10 + index % 2);
    const targetKey = `${variant}-booking-window-${group}`;
    return { group, variant, targetKey, occurrenceId: variant === "museum" ? targetKey : null,
      day: start.slice(0, 10), start, end };
  });
}

async function seedDataset(groupCount: number) {
  assert(Number.isSafeInteger(groupCount) && groupCount >= 2 && groupCount <= 80);
  const key = Buffer.from(process.env.RESERBASE_CREDENTIAL_PROTECTION_KEY ?? "", "base64url");
  assert.equal(key.length, 32, "Benchmark installation requires a credential protection key");
  const dataSource = createBenchmarkDataSource();
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const databaseTime = await readDatabaseTime(dataSource.manager);
    const anchor = new Date(process.env.RESERBASE_BENCHMARK_ANCHOR_DATE
      ?? databaseTime.toISOString().slice(0, 10));
    anchor.setUTCDate(anchor.getUTCDate() + 7);
    assert(anchor.getTime() > databaseTime.getTime());
    const groups = targetSchedule(anchor, groupCount);
    const days = [...new Set(groups.map(({ day }) => day))];
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const schedules = createTypeOrmScheduleRepository(dataSource);
    const requirements = createTypeOrmResourceRequirementRepository(dataSource);
    const identity = createDefaultIdentityService({ dataSource, credentialProtectionKey: key });
    const sessions = { room: [] as string[], museum: [] as string[] };
    const schedule = createSchedule({
      timeZone: "UTC",
      rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime: "09:00", endTime: "11:00" }] }],
      exceptions: [], startIncrementMinutes: 60,
      duration: { kind: "FIXED", minutes: 60 },
      setupBufferMinutes: 0, cleanupBufferMinutes: 0, leadTimeMinutes: 0,
      bookingHorizonMinutes: horizonMinutes,
    });
    for (const variant of variants) {
      const { organizationId, label, contention, independent } = model[variant];
      const scopeNodeId = `${variant}-location`;
      const serviceId = `${variant}-service`;
      const principal = (index: number) => `${variant}-member-${index}`;
      const context = requireOrganizationContext({
        organizationId, principal: { kind: "principal", principalId: principal(0) },
        permissions: [], requestId: "benchmark-install", locale: "en", timeZone: "UTC",
      });
      await dataSource.getRepository("ReserbasePrincipal").insert(range(memberCount).map((index) => ({
        kind: "principal", principalId: principal(index),
      })));
      await tenancy.systemOrganizations.insert({ organizationId, displayName: label, state: "ACTIVE" });
      await tenancy.scopeHierarchy.createScope(context, {
        scopeNodeId, parentScopeNodeId: null, kind: "LOCATION", displayName: label, state: "ACTIVE",
      });
      await tenancy.services.insert(context, { serviceId, displayName: label, state: "ACTIVE" });
      for (const index of range(memberCount)) {
        const principalId = principal(index);
        await tenancy.memberships.insert(context, {
          membershipId: `${principalId}-membership`, principalId, assignedScopeNodeIds: [],
          permissionIds: CORE_PUBLIC_PERMISSION_IDS, roles: ["CUSTOMER"], state: "ACTIVE",
        });
        sessions[variant].push((await identity.issueSession({
          organizationId, principalId, source: "PASSWORD", expiresInSeconds: 900, permissionVersion: 0,
        })).token);
      }
      for (const serviceOfferingId of [contention, independent]) {
        await tenancy.serviceOfferings.insert(context, {
          serviceOfferingId, serviceId, scopeNodeId, displayName: serviceOfferingId,
          inventoryMode: variant === "museum" ? "FIXED_OCCURRENCE" : "ON_DEMAND",
          ownership: { kind: "ORGANIZATION" }, priceDefinition: null,
          visibility: "ORGANIZATION", state: "ACTIVE",
        });
        await schedules.replace(context, createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }), schedule);
        if (variant === "room") {
          const resourceId = `${serviceOfferingId}-room`;
          await tenancy.resources.insert(context, {
            resourceId, primaryScopeNodeId: scopeNodeId, additionalScopeNodeIds: [], displayName: resourceId,
            capacity: { state: "VALUE", value: 1 }, ownership: { kind: "ORGANIZATION" }, state: "ACTIVE",
          });
          await schedules.replace(context, createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resourceId }), schedule);
          const owner = { organizationId, serviceOfferingId };
          await requirements.replace(context, createOfferingAssignmentPolicy({ ...owner, assignmentPolicy: "ASSIGN_AT_HOLD" }), [
            createResourceRequirement({
              ...owner, resourceRequirementId: `${serviceOfferingId}-requirement`, targetKind: "RESOURCE",
              targetId: resourceId, resourceCount: 1, capacityUnitsPerResource: 1, customerSelectionAllowed: true,
              deferredPoolCapacity: null, eligibleResourceIds: [],
            }),
          ]);
        }
      }
      if (variant === "museum") {
        const records = [
          ...groups.flatMap(({ variant, occurrenceId, start, end }) => variant === "museum"
            ? [{ occurrenceId: occurrenceId!, serviceOfferingId: contention, start, end }] : []),
          ...days.map((day) => ({ occurrenceId: `museum-gallery-${day}`, serviceOfferingId: independent,
            start: `${day}T09:00:00.000Z`, end: `${day}T10:00:00.000Z` })),
        ];
        await dataSource.getRepository("ReserbaseOccurrence").insert(records.map((row) => ({
          organizationId, occurrenceId: row.occurrenceId, serviceOfferingId: row.serviceOfferingId,
          scopeNodeId, startAt: new Date(row.start), endAt: new Date(row.end), timeZone: "UTC",
          state: "PUBLISHED", capacityState: "FINITE", capacity: 1, reservedQuantity: 0,
        })));
      }
    }
    const counts = {
      organizations: 2, principals: memberCount * 2, locations: 2, offerings: 4,
      resources: 2, schedules: 6, finiteOccurrences: groups.filter(({ variant }) => variant === "museum").length + days.length,
      initialBookings: 0,
    };
    const dataset: BenchmarkDataset = { anchorDate: anchor.toISOString().slice(0, 10), groups, sessions, counts };
    await writeFile(datasetPath(), JSON.stringify(dataset), { flag: "wx", mode: 0o600 });
  } finally {
    await dataSource.destroy();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2], "seed");
  const config = JSON.parse(await readFile(process.argv[3]!, "utf8")) as {
    warmupSeconds: number; durationSeconds: number;
  };
  assert(config.warmupSeconds % 2 === 0 && config.durationSeconds % 2 === 0);
  await seedDataset((config.warmupSeconds + config.durationSeconds) / 2);
}
