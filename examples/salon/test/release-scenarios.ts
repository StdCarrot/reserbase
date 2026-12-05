import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

import {
  createOfferingAssignmentPolicy,
  createResourceRequirement,
  createSchedule,
  createScheduleOwnerReference,
  requireOrganizationContext,
} from "@reserbase/core";
import {
  createTypeOrmOfferingInvitationRepository,
  createTypeOrmResourceRequirementRepository,
  createTypeOrmScheduleRepository,
  createTypeOrmTenancyRepositories,
} from "@reserbase/typeorm";
import { createReferencePaymentWebhookSecret } from "@reserbase/example-shared/reference";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
} from "@reserbase/server";
import {
  runAgentBrowserSmoke,
  type ReleaseScenarioCase,
  type ReleaseScenarioContext,
} from "@reserbase/testing";

import {
  eligibleStylistId, offeringId, organizationId, poolId, requirementId, salonDate, type SalonMode,
} from "../src/catalog.js";
import { salonCommonContentionCases } from "./release-contention.js";
import { seedSalon, type SalonActor } from "./release-fixture.js";

type Fixture = Awaited<ReturnType<typeof seedSalon>>;
const fixtures = new Map<string, Fixture>();
const csrf = "salon-release-csrf";

export function salonReleaseFixture(ctx: ReleaseScenarioContext) {
  const value = fixtures.get(ctx.origin);
  assert(value, "Salon release fixture has not been provisioned");
  return value;
}

export async function prepareReleaseHost(ctx: ReleaseScenarioContext) {
  fixtures.set(ctx.origin, await seedSalon(ctx.env));
}

export async function cleanupReleaseHost(ctx: ReleaseScenarioContext) {
  const value = fixtures.get(ctx.origin);
  fixtures.delete(ctx.origin);
  if (value?.host.dataSource.isInitialized) await value.host.dataSource.destroy();
}

function session(ctx: ReleaseScenarioContext, actor: SalonActor) {
  const token = salonReleaseFixture(ctx).tokens.get(actor);
  assert(token, "Salon actor has no issued session");
  return token;
}

export async function salonRequest(ctx: ReleaseScenarioContext, actor: SalonActor, path: string, options: {
  method?: "POST" | "PATCH" | "PUT";
  body?: object;
  key?: string;
  origin?: string;
  locale?: string;
} = {}) {
  const origin = options.origin ?? ctx.origin;
  const response = await fetch(`${origin}/api/reserbase/v1${path}`, {
    method: options.method ?? "GET",
    headers: {
      accept: "application/json",
      cookie: `__Host-reserbase_session=${session(ctx, actor)}; __Host-reserbase.csrf=${csrf}`,
      "x-csrf-token": csrf,
      origin,
      "accept-language": options.locale ?? "en",
      "x-organization-id": organizationId,
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.key === undefined ? {} : { "idempotency-key": options.key }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return {
    status: response.status,
    path,
    value: (await response.text().then((body) => body === "" ? null : JSON.parse(body))) as any,
  };
}

function requestedTime(date = salonDate(), hour = "10") {
  return {
    kind: "ON_DEMAND",
    startInstant: `${date}T${hour}:00:00.000Z`,
    endInstant: new Date(Date.parse(`${date}T${hour}:00:00.000Z`) + 3_600_000).toISOString(),
    timeZone: "UTC",
  };
}

function selection(mode: SalonMode) {
  return [{ requirementId: requirementId(mode), targetKind: "RESOURCE", targetId: eligibleStylistId }];
}

async function create(
  ctx: ReleaseScenarioContext,
  actor: SalonActor,
  mode: SalonMode,
  options: Readonly<{ selected?: boolean; origin?: string; hour?: string }> = {},
) {
  return salonRequest(ctx, actor, "/bookings", {
    method: "POST",
    key: randomUUID(),
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    body: {
      serviceOfferingId: offeringId(mode),
      requestedTime: requestedTime(salonDate(), options.hour),
      partySize: 1,
      participantIds: [],
      resourceSelections: options.selected === true ? selection(mode) : [],
    },
  });
}

async function availability(ctx: ReleaseScenarioContext, mode: SalonMode) {
  const date = salonDate();
  const query = new URLSearchParams({
    serviceOfferingId: offeringId(mode),
    startLocalDate: date,
    endLocalDate: date,
    durationMinutes: "60",
    displayTimeZone: "UTC",
  });
  const response = await salonRequest(ctx, "customer", `/availability?${query}`);
  assert.equal(response.status, 200, JSON.stringify(response.value));
  assert(Array.isArray(response.value));
  return response.value.map(({ startInstant }: { startInstant: string }) => startInstant);
}

function expectResponse(response: Awaited<ReturnType<typeof salonRequest>>, status: number) {
  assert.equal(response.status, status, `${response.path} ${JSON.stringify(response.value)}`);
  return response.value;
}

async function booking(ctx: ReleaseScenarioContext, bookingId: string, actor: SalonActor = "customer") {
  return expectResponse(await salonRequest(ctx, actor, `/bookings/${bookingId}`), 200);
}

async function persisted(ctx: ReleaseScenarioContext, mode: SalonMode) {
  const db = salonReleaseFixture(ctx).host.dataSource;
  const bookings = await db.getRepository("ReserbaseBooking")
    .find({ where: { organizationId, serviceOfferingId: offeringId(mode) } });
  return await Promise.all(bookings.map(async ({ bookingId, status, createdByPrincipalId }) => ({
    bookingId,
    status,
    createdByPrincipalId,
    allocations: (await db.getRepository("ReserbaseBookingAllocation")
      .find({ where: { organizationId, bookingId } }))
      .map(({ targetId, targetKind, quantity }) => ({ targetId, targetKind, quantity })),
  })));
}

async function verifyState(ctx: ReleaseScenarioContext, mode: SalonMode, id: string, status: string, targets: string[]) {
  const view = await booking(ctx, id);
  assert.equal(view.status, status);
  assert.equal(view.timeZone, "UTC");
  assert.deepEqual(view.allocations.map(({ targetId }: { targetId: string }) => targetId), targets);
  const state = (await persisted(ctx, mode)).find(({ bookingId }) => bookingId === id);
  assert(state, "Booking not persisted");
  assert.equal(state.status, status);
  assert.deepEqual(state.allocations.map(({ targetId }) => targetId), targets);
  return { publicState: { status: view.status, targets }, persistedState: state, timeZone: "UTC" };
}

async function manage(ctx: ReleaseScenarioContext, actor: SalonActor, id: string, mode: "deferred" | "manual") {
  return salonRequest(ctx, actor, `/bookings/${id}/${mode === "deferred" ? "approve" : "assign"}`, {
    method: "POST",
    key: randomUUID(),
    body: {
      requirementId: mode === "deferred" ? "approval" : requirementId(mode),
      resourceSelections: selection(mode),
    },
  });
}

function headlessBooking(mode: "selected" | "automatic" | "deferred" | "manual") {
  return async (ctx: ReleaseScenarioContext) => {
    const starts = await availability(ctx, mode);
    assert(starts.includes(requestedTime().startInstant));
    if (mode === "selected" || mode === "automatic") {
      assert(!starts.includes(requestedTime(salonDate(), "08").startInstant));
    }
    const created = expectResponse(await create(ctx, "customer", mode, {
      selected: mode === "selected",
    }), 201);
    if (mode === "deferred") {
      await verifyState(ctx, mode, created.bookingId, "PENDING", [poolId]);
      expectResponse(await manage(ctx, "manager", created.bookingId, mode), 200);
    }
    if (mode === "manual") {
      await verifyState(ctx, mode, created.bookingId, "PENDING", []);
      const denied = expectResponse(await manage(ctx, "employee", created.bookingId, mode), 404);
      assert.equal(denied.code, "AUTHORIZATION_DENIED");
      await verifyState(ctx, mode, created.bookingId, "PENDING", []);
      expectResponse(await manage(ctx, "manager", created.bookingId, mode), 200);
    }
    ctx.record(await verifyState(ctx, mode, created.bookingId, "CONFIRMED", [eligibleStylistId]));
  };
}

type BrowserCommands = readonly (readonly string[])[];
function browserCookies(ctx: ReleaseScenarioContext, actor: SalonActor): BrowserCommands {
  return [
    ["cookies", "set", "__Host-reserbase_session", session(ctx, actor), "--path", "/", "--secure", "--httpOnly"],
    ["cookies", "set", "__Host-reserbase.csrf", csrf, "--path", "/", "--secure"],
  ];
}

async function browser(ctx: ReleaseScenarioContext, commands: BrowserCommands, expectedSnapshotText: string) {
  return runAgentBrowserSmoke({
    origin: ctx.origin,
    expectedSnapshotText,
    interactionCommands: commands,
    sessionPrefix: `reserbase-salon-${ctx.id.toLowerCase()}`,
    sensitiveValues: [...salonReleaseFixture(ctx).tokens.values(), csrf],
  });
}

function browserBooking(mode: "selected" | "automatic" | "deferred" | "manual") {
  return async (ctx: ReleaseScenarioContext) => {
    const confirmed = `CONFIRMED · ${eligibleStylistId}`;
    const created = mode === "deferred" ? `PENDING · ${poolId}`
      : mode === "manual" ? "PENDING · Unassigned" : confirmed;
    const commands: string[][] = [
      ...browserCookies(ctx, "customer").map((command) => [...command]),
      ["reload"],
      ["wait", '[data-control="mode"]'],
      ["select", '[data-control="mode"]', mode],
      ["fill", '[data-control="date"]', salonDate()],
      ["click", '[data-action="check"]'],
      ["wait", "--fn", `Boolean(document.querySelector(${JSON.stringify(
        `[data-control="start"] option[value="${requestedTime().startInstant}"]`,
      )}))`],
      ["select", '[data-control="start"]', requestedTime().startInstant],
      ["click", '[data-action="book"]'],
      ["wait", "--text", created],
    ];
    await browser(ctx, commands, created);
    const state = await persisted(ctx, mode);
    assert.equal(state.length, 1);
    const bookingId = String(state[0]!.bookingId);
    const openBooking = (actor: SalonActor): BrowserCommands => [
      ...browserCookies(ctx, actor),
      ["reload"],
      ["wait", '[data-control="mode"]'],
      ["select", '[data-control="mode"]', mode],
      ["fill", '[data-control="lookup"]', bookingId],
    ];
    if (mode === "manual") {
      await browser(ctx, [
        ...openBooking("employee"),
        ["click", '[data-action="assign"]'],
        ["wait", "--text", "AUTHORIZATION_DENIED"],
      ], "AUTHORIZATION_DENIED");
    }
    if (mode === "deferred" || mode === "manual") {
      const action = mode === "deferred" ? "approve" : "assign";
      await browser(ctx, [
        ...openBooking("manager"),
        ["click", `[data-action="${action}"]`],
        ["wait", "--text", "Booking action recorded: CONFIRMED"],
      ], "Booking action recorded: CONFIRMED");
      await browser(ctx, [
        ...openBooking("customer"),
        ["click", '[data-action="lookup"]'],
        ["wait", "--text", confirmed],
      ], confirmed);
    }
    ctx.record(await verifyState(ctx, mode, bookingId, "CONFIRMED", [eligibleStylistId]));
  };
}

async function contend(ctx: ReleaseScenarioContext) {
  const principals = ["customer", "customer-two", "customer-three"] as const;
  if (ctx.target !== "sqlite") {
    assert(ctx.origins.length >= 2 && new Set(ctx.origins.map((_, index) => ctx.originProcessId(index))).size >= 2);
  }
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const attempts = principals.map(async (actor, index) => {
    await barrier;
    return create(ctx, actor, index === 0 ? "selected" : "automatic", {
      selected: index === 0,
      origin: ctx.origins[index % ctx.origins.length]!,
    });
  });
  release();
  const results = await Promise.all(attempts);
  assert.equal(results.filter(({ status }) => status === 201).length, 1, JSON.stringify(results));
  for (const result of results.filter(({ status }) => status !== 201)) {
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.equal(result.value.code, "INVENTORY_CAPACITY_CONFLICT");
  }
  const rows = [...await persisted(ctx, "selected"), ...await persisted(ctx, "automatic")];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "CONFIRMED");
  assert.deepEqual(rows[0]!.allocations, [{ targetId: eligibleStylistId, targetKind: "RESOURCE", quantity: 1 }]);
  ctx.record({ publicState: results.map(({ status, value }) => ({ status, code: value.code ?? null })),
    persistedState: rows, timeZone: "UTC" });
}

const localizedBookingTitles = {
  en: "Bookings",
  ko: "예약",
  ja: "予約",
  de: "Buchungen",
  fr: "Réservations",
};

async function localization(ctx: ReleaseScenarioContext) {
  const path = "/bookings/missing-booking";
  const first = await salonRequest(ctx, "customer", path);
  assert(first.status === 403 || first.status === 404, JSON.stringify(first));
  assert.equal(typeof first.value.code, "string");
  for (const locale of Object.keys(localizedBookingTitles)) {
    const response = await salonRequest(ctx, "customer", path, { locale });
    assert.equal(response.status, first.status);
    assert.equal(response.value.code, first.value.code);
  }
  if (ctx.surface === "browser") {
    const commands: string[][] = [
      ["wait", "--text", "Bookings"],
      ["select", '[data-control="locale"]', "es"],
      ["wait", "--text", "Bookings"],
      ...browserCookies(ctx, "customer").map((command) => [...command]),
      ["reload"],
      ["wait", "--text", "예약"],
      ["select", '[data-control="locale"]', "es"],
      ["wait", "--text", "예약"],
    ];
    for (const [locale, title] of Object.entries(localizedBookingTitles)) {
      commands.push(
        ["select", '[data-control="locale"]', locale],
        ["wait", "--text", title],
        ["fill", '[data-control="lookup"]', "missing-booking"],
        ["click", '[data-action="lookup"]'],
        ["wait", "--text", String(first.value.code)],
      );
    }
    await browser(ctx, commands, localizedBookingTitles.fr);
  }
  const bookingCount = await salonReleaseFixture(ctx).host.dataSource.getRepository("ReserbaseBooking")
    .countBy({ organizationId });
  assert.equal(bookingCount, 0);
  ctx.record({
    publicState: { errorCode: first.value.code, locales: Object.keys(localizedBookingTitles) },
    persistedState: { bookingCount },
    locale: "fr", timeZone: "UTC",
  });
}

async function memberPublication(ctx: ReleaseScenarioContext) {
  const db = salonReleaseFixture(ctx).host.dataSource;
  const member = requireOrganizationContext({
    organizationId,
    principal: { kind: "principal", principalId: "customer" },
    locale: "en",
    timeZone: "UTC",
    requestId: "salon-member-invitation",
    permissions: [],
  });
  const serviceOfferingId = "member-hair-service";
  const parameters = {
    serviceOfferingId,
    serviceId: "hair-service",
    scopeNodeId: "salon",
    displayName: "Private member appointment",
    inventoryMode: "ON_DEMAND",
    ownership: { kind: "PRINCIPAL", principalId: "customer" },
    visibility: "INVITE_ONLY",
    priceDefinition: null,
  };
  const resource = {
    resourceId: "member-stylist",
    primaryScopeNodeId: "salon",
    additionalScopeNodeIds: [],
    displayName: "Member stylist",
    capacity: { state: "VALUE", value: 1 },
    ownership: parameters.ownership,
    state: "ACTIVE",
  };
  expectResponse(await salonRequest(ctx, "customer", "/resources", {
    method: "POST", key: randomUUID(), body: resource,
  }), 201);
  expectResponse(await salonRequest(ctx, "customer", "/service-offerings", {
    method: "POST", key: randomUUID(), body: { ...parameters, state: "ACTIVE" },
  }), 201);
  const schedule = createSchedule({
      timeZone: "UTC",
      rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], intervals: [{ startTime: "10:00", endTime: "18:00" }] }],
      exceptions: [],
      startIncrementMinutes: 30,
      duration: { kind: "FIXED", minutes: 60 },
      setupBufferMinutes: 0,
      cleanupBufferMinutes: 0,
      leadTimeMinutes: 0,
      bookingHorizonMinutes: 525_600,
  });
  const schedules = createTypeOrmScheduleRepository(db);
  await schedules.replace(member,
    createScheduleOwnerReference({ kind: "OFFERING", ownerId: serviceOfferingId }), schedule);
  await schedules.replace(member,
    createScheduleOwnerReference({ kind: "RESOURCE", ownerId: resource.resourceId }), schedule);
  await createTypeOrmResourceRequirementRepository(db).replace(
    member,
    createOfferingAssignmentPolicy({ organizationId, serviceOfferingId, assignmentPolicy: "ASSIGN_AT_HOLD" }),
    [createResourceRequirement({
      organizationId, serviceOfferingId, resourceRequirementId: "member-stylist-requirement",
      targetKind: "RESOURCE", targetId: resource.resourceId, resourceCount: 1,
      capacityUnitsPerResource: 1, customerSelectionAllowed: false,
      deferredPoolCapacity: null, eligibleResourceIds: [],
    })],
  );
  const invites = createTypeOrmOfferingInvitationRepository(db);
  const tenancy = createTypeOrmTenancyRepositories(db);
  const foreignOrg = "salon-other-tenant";
  await tenancy.systemOrganizations.insert({
    organizationId: foreignOrg, displayName: "Other salon", state: "ACTIVE",
  });
  await tenancy.memberships.insert(requireOrganizationContext({
    principal: member.principal, organizationId: foreignOrg,
    locale: "en", timeZone: "UTC", requestId: member.requestId, permissions: [],
  }), {
    membershipId: "foreign-membership", principalId: "customer-two",
    roles: ["CUSTOMER"], assignedScopeNodeIds: [], permissionIds: [], state: "ACTIVE",
  });
  await assert.rejects(invites.grant(member, serviceOfferingId, "foreign-membership"));
  await invites.grant(member, serviceOfferingId, "customer-two-membership");

  const offerPath = `/service-offerings/${serviceOfferingId}`;
  const slots = "/availability?" + new URLSearchParams({
    serviceOfferingId, startLocalDate: salonDate(), endLocalDate: salonDate(), durationMinutes: "60",
  });
  assert.equal((await salonRequest(ctx, "customer-two", offerPath)).status, 200);
  assert.equal((await salonRequest(ctx, "customer-three", offerPath)).status, 404);
  assert.equal((await salonRequest(ctx, "customer-two", slots)).status, 200);
  assert.equal((await salonRequest(ctx, "customer-three", slots)).status, 404);
  for (const actor of ["customer-two", "customer-three"] as const) {
    const list = expectResponse(await salonRequest(ctx, actor, "/service-offerings"), 200);
    assert.equal(list.items.some((row: { serviceOfferingId: string }) => (
      row.serviceOfferingId === serviceOfferingId
    )), actor === "customer-two");
  }
  const bookingInput = {
    serviceOfferingId, requestedTime: requestedTime(), partySize: 1,
    participantIds: [], resourceSelections: [],
  };
  assert.equal((await salonRequest(ctx, "customer-three", "/bookings", {
    method: "POST", key: randomUUID(), body: bookingInput,
  })).status, 404);
  const created = expectResponse(await salonRequest(ctx, "customer-two", "/bookings", {
    method: "POST", key: randomUUID(), body: bookingInput,
  }), 201);

  const membership = expectResponse(await salonRequest(ctx, "administrator", "/memberships/customer-membership", {
    method: "PATCH", key: randomUUID(),
    body: {
      roles: ["CUSTOMER"], assignedScopeNodeIds: ["salon"],
      permissionIds: ["reserbase.catalog.read", "reserbase.booking.read"],
    },
  }), 200);
  assert(!membership.permissionIds.includes("reserbase.catalog.publish"));
  const { serviceOfferingId: _id, ...updates } = parameters;
  const denied = await salonRequest(ctx, "customer", offerPath, {
    method: "PATCH", key: randomUUID(), body: { ...updates, displayName: "Forbidden update" },
  });
  assert.equal(denied.status, 404, JSON.stringify(denied));
  assert.equal(denied.value.code, "AUTHORIZATION_DENIED");
  expectResponse(await salonRequest(ctx, "manager", `/bookings/${created.bookingId}/reassign`, {
    method: "POST", key: randomUUID(),
    body: { resourceSelections: [{
      requirementId: "member-stylist-requirement", targetKind: "RESOURCE", targetId: resource.resourceId,
    }] },
  }), 200);
  const view = await booking(ctx, created.bookingId, "customer-two");
  assert.equal(view.status, "CONFIRMED");
  assert.deepEqual(view.allocations.map(({ targetId }: { targetId: string }) => targetId), [resource.resourceId]);
  const [committed, ownedResource, invitationCount] = await Promise.all([
    db.getRepository("ReserbaseBooking").findOneByOrFail({ organizationId, bookingId: created.bookingId }),
    db.getRepository("ReserbaseResource").findOneByOrFail({ organizationId, resourceId: resource.resourceId }),
    db.getRepository("ReserbaseOfferingInvitation").countBy({ organizationId, serviceOfferingId }),
  ]);
  assert.equal(committed.createdByPrincipalId, "customer-two");
  assert.equal(committed.status, "CONFIRMED");
  assert.equal(ownedResource.ownerPrincipalId, "customer");
  assert.equal(invitationCount, 1);
  ctx.record({
    publicState: { denied: denied.value.code, bookingStatus: view.status },
    persistedState: {
      bookingStatus: committed.status, bookedBy: committed.createdByPrincipalId,
      resourceOwner: ownedResource.ownerPrincipalId, invitationCount,
    },
    timeZone: "UTC",
  });
}

async function runDelivery(ctx: ReleaseScenarioContext, jobId: string) {
  const jobs = salonReleaseFixture(ctx).host.server.jobExecution;
  assert(jobs, "Salon delivery worker is missing");
  const result = await jobs.runOnce({
    kind: "DELIVERY_OUTBOX", jobId, batchSize: 16, attemptLimit: 8,
    deadlineMilliseconds: 10_000, leaseDurationSeconds: 15, leaseOwner: "salon-matrix-worker",
  });
  assert(result.kind === "DELIVERY_OUTBOX");
  return result;
}

async function providerCallback(ctx: ReleaseScenarioContext, event: object, invalid = false) {
  const key = ctx.env.RESERBASE_CREDENTIAL_PROTECTION_KEY;
  assert(key, "Prepared host is missing the callback key");
  const body = JSON.stringify(event);
  const signature = invalid ? "invalid" : createHmac(
    "sha256", createReferencePaymentWebhookSecret(Buffer.from(key, "base64url")),
  ).update(body).digest("hex");
  const response = await fetch(`${ctx.origin}/api/reserbase/payments/callback`, {
    method: "POST",
    headers: { "x-reserbase-payment-signature": signature, "content-type": "application/json" },
    body,
  });
  assert.equal(response.status, invalid ? 400 : 202, await response.text());
}

async function paymentComposition(ctx: ReleaseScenarioContext) {
  const db = salonReleaseFixture(ctx).host.dataSource;
  let bookingId: string;
  let paymentIntentId: string;
  if (ctx.surface === "browser") {
    await browser(ctx, [
      ...browserCookies(ctx, "customer"),
      ["reload"],
      ["wait", '[data-control="mode"]'],
      ["select", '[data-control="mode"]', "payment"],
      ["fill", '[data-control="date"]', salonDate()],
      ["click", '[data-action="check"]'],
      ["wait", "--fn", `Boolean(document.querySelector(${JSON.stringify(
        `[data-control="start"] option[value="${requestedTime().startInstant}"]`,
      )}))`],
      ["select", '[data-control="start"]', requestedTime().startInstant],
      ["click", '[data-action="book"]'],
      ["wait", "--text", `HOLD · ${eligibleStylistId}`],
      ["click", '[data-action="pay"]'],
      ["wait", "--text", "Payment requested"],
    ], "Payment requested");
    const rows = await persisted(ctx, "payment");
    assert.equal(rows.length, 1);
    bookingId = String(rows[0]!.bookingId);
    const intent = await db.getRepository("ReserbasePaymentIntent").findOneByOrFail({ organizationId, bookingId });
    paymentIntentId = String(intent.paymentIntentId);
  } else {
    const held = expectResponse(await create(ctx, "customer", "payment"), 201);
    bookingId = held.bookingId;
    const payment = await salonRequest(ctx, "customer", `/bookings/${bookingId}/payment-intents`, {
      method: "POST", key: randomUUID(),
    });
    assert(payment.status === 201 || payment.status === 202, JSON.stringify(payment));
    paymentIntentId = payment.value.paymentIntentId;
  }
  await verifyState(ctx, "payment", bookingId, "HOLD", [eligibleStylistId]);
  const conflict = expectResponse(await create(ctx, "customer-two", "selected", { selected: true }), 409);
  assert.equal(conflict.code, "INVENTORY_CAPACITY_CONFLICT");

  expectResponse(await salonRequest(ctx, "administrator", "/policies/override", {
    method: "PUT",
    key: randomUUID(),
    body: {
      ownerKind: "OFFERING",
      ownerId: offeringId("selected"),
      policyKey: "waitlist",
      value: { state: "VALUE", value: "MANUAL" },
    },
  }), 200);
  const waitlisted = expectResponse(await salonRequest(ctx, "customer-two", "/waitlist", {
    method: "POST", key: randomUUID(),
    body: {
      target: {
        ...requestedTime(), serviceOfferingId: offeringId("selected"), scopeNodeId: "salon",
        resourcePreferences: [{ targetKind: "RESOURCE", targetId: eligibleStylistId }],
      },
      quantity: 1,
    },
  }), 201);
  const waitId = waitlisted.waitlistEntryId;
  const firstEvent = {
    amountMinor: 5_000, currency: "USD", eventId: randomUUID(), intentKind: "PAYMENT",
    kind: "CAPTURED", organizationId, providerReference: "salon-capture-reference",
    providerSequence: 1, reserbaseIntentId: paymentIntentId,
  };
  if (ctx.surface === "protocol") await providerCallback(ctx, firstEvent, true);
  await providerCallback(ctx, firstEvent);
  const captured = await runDelivery(ctx, PAYMENT_PROVIDER_CALLBACK_JOB_ID);
  assert.equal(captured.succeeded, 1, JSON.stringify(captured));
  const capturedPayment = await db.getRepository("ReserbasePaymentIntent").findOneByOrFail({
    organizationId, paymentIntentId,
  });
  assert.equal(capturedPayment.state, "CAPTURED");
  await verifyState(ctx, "payment", bookingId, "HOLD", [eligibleStylistId]);
  assert.deepEqual((await booking(ctx, bookingId)).unmetRequirements, ["approval"]);
  expectResponse(await salonRequest(ctx, "administrator", "/policies/override", {
    method: "PUT", key: randomUUID(),
    body: {
      ownerKind: "OFFERING", ownerId: offeringId("payment"), policyKey: "refundPolicy",
      value: { state: "VALUE", value: { mode: "NONE" } },
    },
  }), 200);
  const unauthorizedReject = expectResponse(await salonRequest(ctx, "outside-manager",
    `/bookings/${bookingId}/reject`, {
      method: "POST", key: randomUUID(), body: { reason: null },
    }), 404);
  assert.equal(unauthorizedReject.code, "AUTHORIZATION_DENIED");
  await verifyState(ctx, "payment", bookingId, "HOLD", [eligibleStylistId]);
  expectResponse(await salonRequest(ctx, "manager", `/bookings/${bookingId}/reject`, {
    method: "POST", key: randomUUID(), body: { reason: "Unavailable for approval" },
  }), 200);
  const rejected = await booking(ctx, bookingId);
  assert.equal(rejected.status, "REJECTED");
  const refundIntents = db.getRepository("ReserbaseRefundIntent");
  assert.deepEqual(await refundIntents.findBy({ organizationId, paymentIntentId }), []);
  const request = await runDelivery(ctx, PAYMENT_PROVIDER_JOB_ID);
  assert(request.succeeded > 0, JSON.stringify(request));
  const refunds = await refundIntents.findBy({ organizationId, paymentIntentId });
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0]!.state, "DISPATCH_PENDING");
  assert.equal(Number(refunds[0]!.amountMinor), 5_000);
  await runDelivery(ctx, BOOKING_DOMAIN_DELIVERY_JOB_ID);
  await providerCallback(ctx, {
    ...firstEvent, eventId: randomUUID(), intentKind: "REFUND", kind: "FAILED",
    providerReference: "salon-refund-reference", reserbaseIntentId: refunds[0]!.refundIntentId,
  });
  const failed = await runDelivery(ctx, PAYMENT_PROVIDER_CALLBACK_JOB_ID);
  assert.equal(failed.succeeded, 1, JSON.stringify(failed));
  const refunded = await db.getRepository("ReserbaseRefundIntent").findOneByOrFail({
    organizationId, refundIntentId: refunds[0]!.refundIntentId,
  });
  assert.equal(refunded.state, "FAILED");
  const declinedBooking = expectResponse(await create(ctx, "customer", "payment", { hour: "12" }), 201);
  const declinedPayment = await salonRequest(ctx, "customer", `/bookings/${declinedBooking.bookingId}/payment-intents`, {
    method: "POST", key: randomUUID(),
  });
  assert(declinedPayment.status === 201 || declinedPayment.status === 202, JSON.stringify(declinedPayment));
  await providerCallback(ctx, {
    ...firstEvent, eventId: randomUUID(), kind: "DECLINED",
    providerReference: "salon-declined-reference", reserbaseIntentId: declinedPayment.value.paymentIntentId,
  });
  const declinedJob = await runDelivery(ctx, PAYMENT_PROVIDER_CALLBACK_JOB_ID);
  assert.equal(declinedJob.succeeded, 1, JSON.stringify(declinedJob));
  const declinedState = await db.getRepository("ReserbasePaymentIntent").findOneByOrFail({
    organizationId, paymentIntentId: declinedPayment.value.paymentIntentId,
  });
  assert.equal(declinedState.state, "FAILED");
  await verifyState(ctx, "payment", declinedBooking.bookingId, "HOLD", [eligibleStylistId]);
  assert(!(await availability(ctx, "selected")).includes(requestedTime(salonDate(), "12").startInstant));
  expectResponse(await salonRequest(ctx, "customer", `/bookings/${declinedBooking.bookingId}/cancel`, {
    method: "POST", key: randomUUID(), body: { reason: null },
  }), 200);
  assert((await availability(ctx, "selected")).includes(requestedTime(salonDate(), "12").startInstant));

  const promotion = await salonRequest(ctx, "administrator", `/waitlist/${waitId}/promote`, {
    method: "POST", key: randomUUID(),
  });
  assert.equal(promotion.status, 202, JSON.stringify(promotion));
  assert.equal(promotion.value.state, "OFFERED");
  const promoted = expectResponse(await salonRequest(ctx, "customer-two", `/waitlist/${waitId}`), 200);
  assert.equal(promoted.state, "OFFERED");
  const rows = await persisted(ctx, "selected");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.status, "HOLD");
  assert.deepEqual(rows[0]!.allocations.map(({ targetId }) => targetId), [eligibleStylistId]);
  const id = String(rows[0]!.bookingId);
  expectResponse(await salonRequest(ctx, "customer-two", `/bookings/${id}/cancel`, {
    method: "POST", key: randomUUID(), body: { reason: null },
  }), 200);
  assert.equal((await booking(ctx, id, "customer-two")).status, "CANCELLED");
  assert((await availability(ctx, "selected")).includes(requestedTime().startInstant));
  if (ctx.surface === "browser") {
    await browser(ctx, [
      ...browserCookies(ctx, "customer"),
      ["reload"],
      ["wait", '[data-control="lookup"]'],
      ["fill", '[data-control="lookup"]', bookingId],
      ["click", '[data-action="lookup"]'],
      ["wait", "--text", "REJECTED"],
    ], "REJECTED");
  }
  ctx.record({
    publicState: { conflict: conflict.code, rejected: rejected.status, waitlist: promoted.state, final: "CANCELLED" },
    persistedState: { refund: refunded.state, declined: declinedState.state, bookings: await persisted(ctx, "selected") },
    timeZone: "UTC",
  });
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  ...salonCommonContentionCases(salonReleaseFixture),
  { id: "SA-01", surface: "browser", run: browserBooking("selected") },
  { id: "SA-01", surface: "headless", run: headlessBooking("selected") },
  { id: "SA-02", surface: "browser", run: browserBooking("automatic") },
  { id: "SA-02", surface: "headless", run: headlessBooking("automatic") },
  { id: "SA-03", surface: "browser", run: browserBooking("deferred") },
  { id: "SA-03", surface: "headless", run: headlessBooking("deferred") },
  { id: "SA-04", surface: "browser", run: browserBooking("manual") },
  { id: "SA-04", surface: "headless", run: headlessBooking("manual") },
  { id: "SA-05", surface: "contention", run: contend },
  { id: "CX-07", surface: "browser", run: localization },
  { id: "CX-07", surface: "headless", run: localization },
  { id: "CX-11", surface: "headless", run: memberPublication },
  { id: "CX-04", surface: "headless", run: paymentComposition },
  { id: "CX-04", surface: "browser", run: paymentComposition },
  { id: "CX-04", surface: "protocol", run: paymentComposition },
];
