import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { createReferencePaymentWebhookSecret } from "@reserbase/example-shared/reference";
import {
  BOOKING_DOMAIN_DELIVERY_JOB_ID,
  PAYMENT_PROVIDER_CALLBACK_JOB_ID,
  PAYMENT_PROVIDER_JOB_ID,
  WAITLIST_PROMOTION_JOB_ID,
} from "@reserbase/server";
import { createTypeOrmTenancyRepositories } from "@reserbase/typeorm";
import { runAgentBrowserSmoke, type ReleaseScenarioCase, type ReleaseScenarioContext } from "@reserbase/testing";

import { museumOrganizationId, museumScopeNodeId } from "../src/admission.ts";
import { museumContentionScenarios } from "./contention-release.ts";
import { museumOutboxScenarios } from "./outbox-release.ts";
import {
  cleanupMuseumRelease,
  fixedAdmission,
  flexibleAdmission,
  museumCsrf,
  museumRequest,
  preparedMuseum,
  prepareMuseumRelease,
  runMuseumJob,
} from "./release-fixture.ts";

export const prepareReleaseHost = prepareMuseumRelease;
export const cleanupReleaseHost = cleanupMuseumRelease;

type Scenario = (context: ReleaseScenarioContext) => Promise<void>;

function entries(id: string, surfaces: readonly ReleaseScenarioCase["surface"][], run: Scenario) {
  return surfaces.map((surface) => ({ id, surface, run }));
}

const conflict = (result: Awaited<ReturnType<typeof museumRequest>>) => {
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.code, "INVENTORY_CAPACITY_CONFLICT");
};

function order(context: ReleaseScenarioContext, body: object, options: Parameters<typeof museumRequest>[2] = {}) {
  return museumRequest(context, "/bookings", { ...options, method: "POST", body });
}

function available(context: ReleaseScenarioContext, offering: string, date = preparedMuseum(context).date) {
  return museumRequest(context, "/availability?" + new URLSearchParams({
    serviceOfferingId: offering,
    startLocalDate: date,
    endLocalDate: date,
    durationMinutes: "60",
    displayTimeZone: "UTC",
  }));
}

function occurrence(context: ReleaseScenarioContext, id: string) {
  return museumRequest(context, "/occurrences/" + id, { actor: "manager" });
}

async function browserOrder(
  context: ReleaseScenarioContext,
  product: string,
  size: number,
  result: string,
  changeTo?: number,
) {
  const { date, sessions } = preparedMuseum(context);
  const cookieOptions = ["--url", context.origin, "--secure", "--path", "/"] as const;
  const commands = [
    ["cookies", "set", "__Host-reserbase_session", sessions.visitor, ...cookieOptions, "--httpOnly"],
    ["cookies", "set", "__Host-reserbase.csrf", museumCsrf, ...cookieOptions],
    ["reload"],
    ["wait", 'select:has(option[value="' + product + '"])'],
    ["snapshot", "-i", "--delta"],
    ["select", 'select:has(option[value="' + product + '"])', product],
    ["eval", `(() => {
      const dateField = document.querySelector('input[type="date"]');
      dateField.value = ${JSON.stringify(date)};
      dateField.dispatchEvent(new Event("change", { bubbles: true }));
    })()`],
    ["find", "role", "button", "click", "--name", "Find admission times"],
    ["wait", "--text", "Admission times available"],
    ["find", "label", "Party size", "fill", String(size), "--exact"],
    ["find", "role", "button", "click", "--name", "Book admission"],
    ...changeTo === undefined ? [] : [
      ["wait", "--text", "CONFIRMED"],
      ["find", "label", "New party size", "fill", String(changeTo), "--exact"],
      ["find", "role", "button", "click", "--name", "Change party size"],
    ],
    ["wait", "--text", result],
    ["snapshot", "-i", "--delta"],
  ];
  const evidence = await runAgentBrowserSmoke({
    origin: context.origin,
    interactionCommands: commands,
    expectedSnapshotText: result,
    sessionPrefix: "reserbase-museum",
    sensitiveValues: [sessions.visitor, museumCsrf],
  });
  return { observed: result, snapshot: evidence.snapshot };
}

async function visitorBookingId(context: ReleaseScenarioContext, serviceOfferingId: string) {
  const { dataSource } = preparedMuseum(context);
  const [booking] = await dataSource.getRepository("ReserbaseBooking").find({
    where: { organizationId: museumOrganizationId, serviceOfferingId, createdByPrincipalId: "museum-visitor" },
    order: { createdAt: "ASC" },
  });
  assert(booking);
  return booking.bookingId as string;
}

async function finiteFixed(context: ReleaseScenarioContext) {
  const before = await available(context, "scheduled-visit");
  assert.equal(before.status, 200);
  assert(before.body.some((slot: { occurrenceId: string }) => slot.occurrenceId === "scheduled-visit"));
  let statuses: number[];
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "scheduled-visit", 3, "CONFIRMED");
    const denied = await order(context, fixedAdmission("scheduled-visit", 2), { actor: "companion" });
    conflict(denied);
    statuses = [201, denied.status];
  } else {
    const outcomes = await Promise.all([
      order(context, fixedAdmission("scheduled-visit", 3), { origin: context.origins[0] }),
      order(context, fixedAdmission("scheduled-visit", 2), { actor: "companion", origin: context.origins[1] }),
    ]);
    statuses = outcomes.map(({ status }) => status).sort((left, right) => left - right);
    assert.deepEqual(statuses, [201, 409], JSON.stringify(outcomes));
    conflict(outcomes.find(({ status }) => status === 409)!);
  }
  const current = await occurrence(context, "scheduled-visit");
  assert.equal(current.status, 200);
  assert.equal(current.body.capacity, 4);
  assert([2, 3].includes(current.body.reservedQuantity));
  context.record({
    publicState: { availableBefore: before.body, statuses, browser },
    persistedState: { capacity: current.body.capacity, reservedQuantity: current.body.reservedQuantity },
    locale: "en", timeZone: "UTC",
  });
}

async function unlimitedFixed(context: ReleaseScenarioContext) {
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "open-gallery-tour", 20, "CONFIRMED");
  } else {
    assert.equal((await order(context, fixedAdmission("open-gallery-tour", 20))).status, 201);
  }
  const second = await order(context, fixedAdmission("open-gallery-tour", 40), { actor: "companion" });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const future = await order(context, fixedAdmission("open-gallery-tour", 1, "open-gallery-tour-future"));
  assert.equal(future.body.code, "OCCURRENCE_NOT_ELIGIBLE");
  const current = await occurrence(context, "open-gallery-tour");
  assert.equal(current.status, 200);
  assert.equal(current.body.capacityState, "UNLIMITED");
  assert.equal(current.body.capacity, null);
  assert.equal(current.body.reservedQuantity, null);
  const invalidWaitlist = await museumRequest(context, "/waitlist", {
    method: "POST",
    body: { target: waitlistTarget("open-gallery-tour", "UNLIMITED"), quantity: 1 },
  });
  assert.equal(invalidWaitlist.status, 400);
  context.record({
    publicState: { browser, secondStatus: second.status, ineligible: future.body.code, waitlistStatus: invalidWaitlist.status },
    persistedState: { capacityState: current.body.capacityState, reservedQuantity: current.body.reservedQuantity },
    locale: "en", timeZone: "UTC",
  });
}

async function finiteFlexible(context: ReleaseScenarioContext) {
  const { date, dataSource } = preparedMuseum(context);
  const overlap = flexibleAdmission("gallery-entry", 2, date, 10);
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "gallery-entry", 2, "CONFIRMED");
    conflict(await order(context, overlap, { actor: "companion" }));
  } else {
    const results = await Promise.all([
      order(context, overlap, { origin: context.origins[0] }),
      order(context, overlap, { actor: "companion", origin: context.origins[1] }),
    ]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409], JSON.stringify(results));
    conflict(results.find(({ status }) => status === 409)!);
  }
  const later = await order(context, flexibleAdmission("gallery-entry", 3, date, 11));
  assert.equal(later.status, 201, JSON.stringify(later.body));
  const allocations = await dataSource.getRepository("ReserbaseBookingAllocation").find({
    where: { organizationId: museumOrganizationId, targetId: "gallery-entry-gate" },
    order: { allocationStartAt: "ASC" },
  });
  assert.deepEqual(allocations.map(({ quantity }) => quantity), [2, 3]);
  assert.equal(allocations[0]!.allocationEndAt.toISOString(), allocations[1]!.allocationStartAt.toISOString());
  context.record({
    publicState: { browser, overlappingDenied: true, laterStatus: later.status },
    persistedState: { quantities: allocations.map(({ quantity }) => quantity), adjacent: true },
    locale: "en", timeZone: "UTC",
  });
}

async function unlimitedFlexible(context: ReleaseScenarioContext) {
  const { date, dataSource } = preparedMuseum(context);
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "open-gallery-entry", 50, "CONFIRMED");
  } else {
    assert.equal((await order(context, flexibleAdmission("open-gallery-entry", 50, date, 10))).status, 201);
  }
  const second = await order(context, flexibleAdmission("open-gallery-entry", 75, date, 10), { actor: "companion" });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const outside = await order(context, flexibleAdmission("open-gallery-entry", 1, date, 8));
  assert.equal(outside.status, 409, JSON.stringify(outside.body));
  assert(["INVENTORY_CAPACITY_CONFLICT", "SCHEDULE_NOT_AVAILABLE", "RESOURCE_ASSIGNMENT_CONFLICT"].includes(outside.body.code));
  const rows = await dataSource.getRepository("ReserbaseBookingAllocation").findBy({
    organizationId: museumOrganizationId, targetId: "open-gallery-entry-gate",
  });
  assert.deepEqual(rows.map(({ quantity }) => quantity).sort((left, right) => left - right), [50, 75]);
  context.record({
    publicState: { browser, secondStatus: second.status, outsideSchedule: outside.body.code },
    persistedState: { capacityState: "UNLIMITED", quantities: [50, 75] },
    locale: "en", timeZone: "UTC",
  });
}

function waitlistTarget(product: string, capacityState: "FINITE" | "UNLIMITED" = "FINITE") {
  return {
    kind: "FIXED_OCCURRENCE",
    serviceOfferingId: product,
    occurrenceId: product,
    scopeNodeId: museumScopeNodeId,
    bookingSeriesId: null,
    recurrenceId: null,
    capacityState,
  };
}

async function promotesWaitlist(context: ReleaseScenarioContext) {
  const { dataSource, manager } = preparedMuseum(context);
  await createTypeOrmTenancyRepositories(dataSource).policyAssignments.put(manager, {
    owner: { organizationId: museumOrganizationId, kind: "OFFERING", ownerId: "scheduled-visit" },
    policyKey: "waitlist",
    value: { state: "VALUE", value: "AUTO_CONFIRM" },
  });
  const first = await order(context, fixedAdmission("scheduled-visit", 2));
  const second = await order(context, fixedAdmission("scheduled-visit", 2), { actor: "companion" });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const joined = await museumRequest(context, "/waitlist", {
    method: "POST", actor: "companion",
    body: { target: waitlistTarget("scheduled-visit"), quantity: 2 },
  });
  assert.equal(joined.status, 201, JSON.stringify(joined.body));
  const cancel = (bookingId: string, actor: "visitor" | "companion", origin?: string) => museumRequest(
    context, "/bookings/" + bookingId + "/cancel", { method: "POST", actor, origin, body: { reason: null } },
  );
  const cancelled = await Promise.all([
    cancel(first.body.bookingId, "visitor", context.origins[0]),
    cancel(second.body.bookingId, "companion", context.origins[1]),
  ]);
  assert(cancelled.every(({ status }) => status === 200));
  const work = await runMuseumJob(context, WAITLIST_PROMOTION_JOB_ID);
  assert.equal(work.succeeded, 2, JSON.stringify(work));
  const rerun = await runMuseumJob(context, WAITLIST_PROMOTION_JOB_ID);
  assert.equal(rerun.claimed, rerun.succeeded, JSON.stringify(rerun));
  const drained = await runMuseumJob(context, WAITLIST_PROMOTION_JOB_ID);
  assert.equal(drained.claimed, 0);
  const entry = await museumRequest(context, "/waitlist/" + joined.body.waitlistEntryId, { actor: "companion" });
  assert.equal(entry.status, 200, JSON.stringify(entry.body));
  assert.equal(entry.body.state, "PROMOTED");
  const current = await occurrence(context, "scheduled-visit");
  assert.equal(current.body.reservedQuantity, 2);
  context.record({
    publicState: { cancellations: cancelled.map(({ status }) => status), promotion: entry.body.state },
    persistedState: {
      reservedQuantity: current.body.reservedQuantity,
      processed: work.succeeded,
      followUp: rerun.succeeded,
      replay: drained.claimed,
    },
    locale: "en", timeZone: "UTC",
  });
}

async function changesPartySize(context: ReleaseScenarioContext) {
  const contender = await order(context, fixedAdmission("scheduled-visit", context.surface === "browser" ? 2 : 1), {
    actor: "companion",
  });
  assert.equal(contender.status, 201);
  let initialId: string;
  let statuses: number[];
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "scheduled-visit", 2, "INVENTORY_CAPACITY_CONFLICT", 3);
    initialId = await visitorBookingId(context, "scheduled-visit");
    statuses = [201, 409];
  } else {
    const original = await order(context, fixedAdmission("scheduled-visit", 2));
    assert.equal(original.status, 201);
    initialId = original.body.bookingId;
    const [grow, compete] = await Promise.all([
      museumRequest(context, "/bookings/" + initialId + "/party-size", {
        method: "POST", origin: context.origins[0], body: { partySize: 3, resourceSelections: [] },
      }),
      order(context, fixedAdmission("scheduled-visit", 1), { actor: "companion", origin: context.origins[1] }),
    ]);
    assert(
      (grow.status === 200 && compete.status === 409)
      || (grow.status === 409 && compete.status === 201),
      JSON.stringify([grow, compete]),
    );
    conflict(grow.status === 409 ? grow : compete);
    statuses = [grow.status, compete.status];
  }
  const current = await museumRequest(context, "/bookings/" + initialId);
  assert.equal(current.status, 200);
  assert.equal(current.body.partySize, context.surface !== "browser" && statuses[0] === 200 ? 3 : 2);
  const inventory = await occurrence(context, "scheduled-visit");
  assert.equal(inventory.body.reservedQuantity, 4);
  context.record({
    publicState: { browser, statuses, partySize: current.body.partySize },
    persistedState: { reservedQuantity: inventory.body.reservedQuantity },
    locale: "en", timeZone: "UTC",
  });
}

async function visitsPaidExhibition(context: ReleaseScenarioContext) {
  const { dataSource } = preparedMuseum(context);
  let browser: Awaited<ReturnType<typeof browserOrder>> | null = null;
  let bookingId: string;
  if (context.surface === "browser") {
    browser = await browserOrder(context, "paid-exhibition", 2, "HOLD");
    bookingId = await visitorBookingId(context, "paid-exhibition");
  } else {
    const booked = await order(context, fixedAdmission("paid-exhibition", 2));
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    assert.equal(booked.body.status, "HOLD");
    bookingId = booked.body.bookingId;
  }
  conflict(await order(context, fixedAdmission("paid-exhibition", 1), { actor: "companion" }));
  const intent = await museumRequest(context, "/bookings/" + bookingId + "/payment-intents", {
    method: "POST", body: {},
  });
  assert.equal(intent.status, 202, JSON.stringify(intent.body));
  const paymentIntentId = intent.body.paymentIntentId;
  const isProtocol = context.surface === "protocol";
  if (isProtocol) {
    const key = context.env.RESERBASE_CREDENTIAL_PROTECTION_KEY;
    assert(key);
    const body = JSON.stringify({
      intentKind: "PAYMENT", kind: "DECLINED", organizationId: museumOrganizationId,
      eventId: "museum-provider-decline", providerSequence: 1, providerReference: "museum-decline",
      reserbaseIntentId: paymentIntentId, amountMinor: 800, currency: "USD",
    });
    const signature = createHmac("sha256", createReferencePaymentWebhookSecret(Buffer.from(key, "base64url")))
      .update(body).digest("hex");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(context.origin + "/api/reserbase/payments/callback", {
        method: "POST", body, headers: { "content-type": "application/json", "x-reserbase-payment-signature": signature },
      });
      assert.equal(response.status, 202, await response.text());
    }
    const callback = await runMuseumJob(context, PAYMENT_PROVIDER_CALLBACK_JOB_ID);
    assert.equal(callback.succeeded, 1, JSON.stringify(callback));
  } else {
    const dispatched = await runMuseumJob(context, PAYMENT_PROVIDER_JOB_ID);
    assert.equal(dispatched.succeeded, 1, JSON.stringify(dispatched));
  }
  const payment = await dataSource.getRepository("ReserbasePaymentIntent").findOneByOrFail({ paymentIntentId });
  assert.equal(payment.state, isProtocol ? "FAILED" : "CAPTURED");
  const rejected = await museumRequest(context, "/bookings/" + bookingId + "/reject", {
    actor: "manager", method: "POST", body: { reason: "Exhibition cancelled by the museum" },
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.status, "REJECTED");
  const refundIntents = dataSource.getRepository("ReserbaseRefundIntent");
  assert.deepEqual(await refundIntents.findBy({ paymentIntentId }), []);
  if (!isProtocol) {
    const requested = await runMuseumJob(context, PAYMENT_PROVIDER_JOB_ID);
    assert.equal(requested.succeeded, 1, JSON.stringify(requested));
    const pending = await refundIntents.findBy({ paymentIntentId });
    assert.deepEqual(pending.map(({ state, amountMinor }) => ({
      state, amountMinor: Number(amountMinor),
    })), [{ state: "DISPATCH_PENDING", amountMinor: 800 }]);
    const dispatched = await runMuseumJob(context, PAYMENT_PROVIDER_JOB_ID);
    assert.equal(dispatched.succeeded, 1, JSON.stringify(dispatched));
  }
  await runMuseumJob(context, BOOKING_DOMAIN_DELIVERY_JOB_ID);
  const refunds = await refundIntents.findBy({ paymentIntentId });
  assert.deepEqual(refunds.map(({ state }) => state), isProtocol ? [] : ["SUCCEEDED"]);
  const inventory = await occurrence(context, "paid-exhibition");
  assert.equal(inventory.body.reservedQuantity, 0);
  context.record({
    publicState: { browser, initial: "HOLD", rejection: rejected.body.status, protocol: isProtocol },
    persistedState: { payment: payment.state, refunds: refunds.map(({ state }) => state), reservedQuantity: 0 },
    locale: "en", timeZone: "UTC",
  });
}

export const releaseScenarios: readonly ReleaseScenarioCase[] = [
  ...entries("MU-01", ["headless", "browser", "contention"], finiteFixed),
  ...entries("MU-02", ["headless", "browser"], unlimitedFixed),
  ...entries("MU-03", ["headless", "browser", "contention"], finiteFlexible),
  ...entries("MU-04", ["headless", "browser"], unlimitedFlexible),
  ...entries("MU-05", ["headless", "contention"], promotesWaitlist),
  ...entries("MU-06", ["headless", "browser", "contention"], changesPartySize),
  ...entries("CX-04", ["headless", "browser", "protocol"], visitsPaidExhibition),
  ...museumOutboxScenarios,
  ...museumContentionScenarios,
];
