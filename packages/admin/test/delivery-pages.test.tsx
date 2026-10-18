/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import {
  ADMIN_CAPABILITY_PERMISSIONS,
  CORE_ADMIN_PAGES,
  CoreAdminPage,
  DELIVERY_ADMIN_PAGES,
  createAdminNavigation,
} from "../src/index.js";

function capabilities(...granted: readonly string[]) {
  return Object.freeze(Object.fromEntries(
    Object.keys(ADMIN_CAPABILITY_PERMISSIONS).map((capability) => [
      capability,
      granted.includes(capability),
    ]),
  ));
}

describe("delivery administration", () => {
  test("owns every Stage 5 administration area and permission", () => {
    expect(DELIVERY_ADMIN_PAGES.map(({ id }) => id)).toEqual([
      "waitlists",
      "webhooks",
      "payments",
      "refunds",
      "notification-templates",
      "provider-state",
      "dead-letters",
    ]);
    expect(CORE_ADMIN_PAGES.slice(-DELIVERY_ADMIN_PAGES.length))
      .toEqual(DELIVERY_ADMIN_PAGES);
    expect(ADMIN_CAPABILITY_PERMISSIONS).toMatchObject({
      waitlistManage: "reserbase.waitlist.manage",
      webhookRead: "reserbase.webhook.read",
      webhookManage: "reserbase.webhook.manage",
      paymentManage: "reserbase.payment.manage",
      refundManage: "reserbase.refund.manage",
      notificationRead: "reserbase.notification.read",
      notificationManage: "reserbase.notification.manage",
      providerRead: "reserbase.provider.read",
      deadLetterRead: "reserbase.dead-letter.read",
      deadLetterManage: "reserbase.dead-letter.manage",
    });
  });

  test("filters delivery pages by their read capability", () => {
    const navigation = createAdminNavigation({
      mountPath: "/operations",
      capabilities: capabilities(
        "waitlistManage",
        "notificationRead",
        "providerRead",
        "deadLetterRead",
      ),
    });
    expect(navigation.map(({ id }) => id)).toEqual([
      "waitlists",
      "notification-templates",
      "provider-state",
      "dead-letters",
    ]);
  });

  test("requires explicit confirmation before dead-letter replay", async () => {
    const page = DELIVERY_ADMIN_PAGES.find(({ id }) => id === "dead-letters")!;
    const onSubmit = vi.fn(async () => {});
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(<CoreAdminPage
        page={page}
        capabilities={capabilities("deadLetterRead", "deadLetterManage")}
        state={{ status: "ready", data: { items: [], nextCursor: null } }}
        onSubmit={onSubmit}
      />);
    });

    const form = container.querySelector("form")!;
    const eventId = form.querySelector<HTMLInputElement>('input[name="eventId"]')!;
    eventId.value = "event-one";
    expect(form.querySelector<HTMLInputElement>('input[name="confirmed"]')?.required)
      .toBe(true);
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith("deadLetter.replay", {
      path: { eventId: "event-one" },
      body: {},
    });
    expect(renderToStaticMarkup(<CoreAdminPage
      page={page}
      capabilities={capabilities("deadLetterRead")}
      state={{ status: "ready" }}
    />)).not.toContain("Replay dead letter");
  });
});
