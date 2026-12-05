import { afterEach, describe, expect, test } from "vitest";
import { requireOrganizationContext } from "@reserbase/core";
import { createReserbaseClient } from "@reserbase/sdk";
import { createTypeOrmOfferingInvitationRepository, createTypeOrmTenancyRepositories } from "@reserbase/typeorm";

import {
  createSalonFixture,
  salonEvidenceDate,
  type SalonFixture,
} from "../src/fixture.js";
import { eligibleStylistId, offeringId, organizationId, requirementId, salonDate, salonScopeId } from "../src/catalog.js";
import { seedSalon } from "./release-fixture.js";

test("the Salon hold offering confirms an ordinary hold through the public SDK and retains its allocation", async () => {
  const origin = "http://127.0.0.1:3101";
  const { host, tokens } = await seedSalon({ NODE_ENV: "test", RESERBASE_PUBLIC_ORIGIN: origin });
  try {
    const client = createReserbaseClient({
      baseUrl: origin + host.publicMountPaths.apiPath,
      async fetch(input, init) {
        const request = new Request(input, init);
        return request.method === "POST" ? host.next.POST(request) : host.next.GET(request);
      },
      headers: {
        cookie: `__Host-reserbase_session=${tokens.get("customer")}; __Host-reserbase.csrf=proof`,
        "x-csrf-token": "proof",
        origin,
      },
    });
    const date = salonDate();
    const held = await client.bookingCreate({
      organizationId,
      idempotencyKey: "salon-hold-create",
      body: {
        serviceOfferingId: offeringId("hold"),
        requestedTime: {
          kind: "ON_DEMAND", startInstant: `${date}T10:00:00.000Z`, endInstant: `${date}T11:00:00.000Z`, timeZone: "UTC",
        },
        participantIds: [], partySize: 1, resourceSelections: [],
      },
    }) as { bookingId: string; status: string; allocationIds: readonly string[] };
    expect(held.status).toBe("HOLD");
    expect(held.allocationIds).toHaveLength(1);
    const input = { organizationId, path: { bookingId: held.bookingId }, idempotencyKey: "salon-hold-confirm" };
    const confirmed = await client.bookingConfirmHold(input);
    expect(confirmed).toMatchObject({ bookingId: held.bookingId, status: "CONFIRMED", allocationIds: held.allocationIds });
    await expect(client.bookingConfirmHold(input)).resolves.toEqual(confirmed);
    await expect(client.bookingRead({ organizationId, path: input.path }))
      .resolves.toMatchObject({ status: "CONFIRMED", holdExpiresInstant: null });
  } finally {
    await host.dataSource.destroy();
  }
});

test("the public manual assignment requires the live grant and authority over the selected stylist", async () => {
  const origin = "http://127.0.0.1:3101";
  const { host, tokens } = await seedSalon({ NODE_ENV: "test", RESERBASE_PUBLIC_ORIGIN: origin });
  try {
    const tenancy = createTypeOrmTenancyRepositories(host.dataSource);
    const owner = requireOrganizationContext({
      principal: { kind: "principal", principalId: "customer" }, organizationId,
      locale: "en", timeZone: "UTC", requestId: "salon-manual-authority", permissions: [],
    });
    const serviceOfferingId = offeringId("manual");
    await tenancy.serviceOfferings.update(owner, serviceOfferingId, {
      serviceId: "hair-service", scopeNodeId: salonScopeId, displayName: "Invited stylist booking",
      inventoryMode: "ON_DEMAND", ownership: { kind: "PRINCIPAL", principalId: "customer" },
      visibility: "INVITE_ONLY", priceDefinition: null,
    });
    const invitations = createTypeOrmOfferingInvitationRepository(host.dataSource);
    await invitations.grant(owner, serviceOfferingId, "customer-two-membership");
    await invitations.grant(owner, serviceOfferingId, "employee-membership");

    const post = (actor: "customer-two" | "employee", path: string, key: string, body: unknown) => (
      host.next.POST(new Request(origin + host.publicMountPaths.apiPath + path, {
        method: "POST", body: JSON.stringify(body),
        headers: {
          "content-type": "application/json", "idempotency-key": key,
          cookie: `__Host-reserbase_session=${tokens.get(actor)}; __Host-reserbase.csrf=proof`,
          "x-csrf-token": "proof", origin,
        },
      }))
    );
    const date = salonDate();
    const booking = await post("customer-two", "/bookings", "invited-manual-booking", {
      serviceOfferingId, participantIds: [], partySize: 1, resourceSelections: [],
      requestedTime: {
        kind: "ON_DEMAND", startInstant: `${date}T10:00:00.000Z`, endInstant: `${date}T11:00:00.000Z`, timeZone: "UTC",
      },
    });
    expect(booking.status).toBe(201);
    const created = await booking.json() as { bookingId: string; status: string };
    expect(created.status).toBe("PENDING");
    const assignPath = `/bookings/${created.bookingId}/assign`;
    const assign = {
      requirementId: requirementId("manual"),
      resourceSelections: [{ targetKind: "RESOURCE", targetId: eligibleStylistId, requirementId: requirementId("manual") }],
    };
    for (const actor of ["customer-two", "employee"] as const) {
      const denial = await post(actor, assignPath, `manual-denied-${actor}`, assign);
      expect(denial.status).toBe(404);
      await expect(denial.json()).resolves.toMatchObject({ code: "AUTHORIZATION_DENIED" });
    }
    const employeeGrant = { roles: ["EMPLOYEE"] as const, assignedScopeNodeIds: [salonScopeId] };
    await tenancy.memberships.update(owner, "employee-membership", {
      ...employeeGrant, permissionIds: ["reserbase.booking.assign"],
    });
    const assigned = await post("employee", assignPath, "manual-authorized", assign);
    expect(assigned.status).toBe(200);
    await expect(assigned.json()).resolves.toMatchObject({ status: "CONFIRMED" });
    expect(await host.dataSource.getRepository("ReserbaseBookingAllocation").findBy({ organizationId, bookingId: created.bookingId }))
      .toEqual([expect.objectContaining({ targetKind: "RESOURCE", targetId: eligibleStylistId })]);

    await tenancy.memberships.update(owner, "employee-membership", { ...employeeGrant, permissionIds: [] });
    const revoked = await post("employee", assignPath, "manual-authorized", assign);
    expect(revoked.status).toBe(404);
    await expect(revoked.json()).resolves.toMatchObject({ code: "AUTHORIZATION_DENIED" });
  } finally {
    await host.dataSource.destroy();
  }
});

const openFixtures = new Set<SalonFixture>();

afterEach(async () => {
  await Promise.all([...openFixtures].map((fixture) => fixture.close()));
  openFixtures.clear();
});

async function fixture() {
  const created = await createSalonFixture();
  openFixtures.add(created);
  return created;
}

describe("salon reservation engine evidence", () => {
  test("SA-01 engine evidence: selected assignment follows that eligible stylist and schedule", async () => {
    const salon = await fixture();

    await expect(salon.availabilityForStylist(
      "stylist-eligible",
      salonEvidenceDate,
    )).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        startInstant: `${salonEvidenceDate}T10:00:00.000Z`,
      }),
    ]));
    await expect(salon.reserveSelected("selected-booking"))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(salon.allocationTargets("selected-booking"))
      .resolves.toEqual(["stylist-eligible"]);
  });

  test("SA-02 engine evidence: automatic assignment uses only explicitly eligible stylists", async () => {
    const salon = await fixture();

    await expect(salon.reserveAutomatic("automatic-booking"))
      .resolves.toMatchObject({ status: "CONFIRMED" });
    await expect(salon.allocationTargets("automatic-booking"))
      .resolves.toEqual(["stylist-eligible"]);
    expect(salon.employeeResources()).toContain("stylist-ineligible");
  });

  test("SA-03 engine evidence: approval-deferred assignment reserves pool capacity then commits one stylist", async () => {
    const salon = await fixture();

    await expect(salon.submitDeferred("deferred-booking")).resolves.toEqual({
      allocationTargets: ["stylist-pool"],
      status: "PENDING",
    });
    await expect(salon.approveDeferred("deferred-booking")).resolves.toEqual({
      allocationTargets: ["stylist-eligible"],
      status: "CONFIRMED",
    });
    await salon.submitDeferred("deferred-conflict");
    await expect(salon.approveDeferred("deferred-conflict"))
      .rejects.toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(salon.bookingState("deferred-conflict")).resolves.toEqual({
      allocationTargets: ["stylist-pool"],
      status: "PENDING",
    });
  });

  test("SA-04 engine evidence: manual assignment requires manager authority before confirmation", async () => {
    const salon = await fixture();

    await expect(salon.submitManual("manual-booking")).resolves.toEqual({
      allocationTargets: [],
      status: "PENDING",
    });
    await expect(salon.assignManual("employee", "manual-booking"))
      .rejects.toMatchObject({ code: "TENANT_RECORD_NOT_FOUND" });
    await expect(salon.assignManual("manager", "manual-booking"))
      .resolves.toEqual({
        allocationTargets: ["stylist-eligible"],
        status: "CONFIRMED",
      });
  });

  test("SA-05 engine evidence: specific and automatic contenders cannot exceed the last eligible stylist", async () => {
    const salon = await fixture();
    const results = await salon.competeForLastStylist();

    expect(results.filter(({ status }) => status === "fulfilled"))
      .toHaveLength(1);
    expect(results.filter(({ status }) => status === "rejected"))
      .toHaveLength(1);
    expect(results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )?.reason).toMatchObject({ code: "INVENTORY_CAPACITY_CONFLICT" });
    await expect(salon.committedTargets()).resolves.toEqual([
      "stylist-eligible",
    ]);
    expect(salon.evidenceSurface).toBe("ENGINE_EVIDENCE");
    expect(salon.evidenceLimitations).toContain(
      "Browser presentation and administration remain Stage 3 evidence",
    );
  });
});
