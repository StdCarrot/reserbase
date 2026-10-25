/** @vitest-environment happy-dom */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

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

const mountedRoots: Array<Readonly<{
  container: HTMLDivElement;
  root: ReturnType<typeof createRoot>;
}>> = [];

function createTestRoot() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push(Object.freeze({ container, root }));
  return Object.freeze({ container, root });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const { container, root } of mountedRoots.splice(0).reverse()) {
    await act(async () => root.unmount());
    container.remove();
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});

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
    const { container, root } = createTestRoot();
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

  test("submits every webhook management action through its public operation", async () => {
    const page = DELIVERY_ADMIN_PAGES.find(({ id }) => id === "webhooks")!;
    const onSubmit = vi.fn(async () => {});
    const { container, root } = createTestRoot();
    await act(async () => {
      root.render(<CoreAdminPage
        page={page}
        capabilities={capabilities("webhookRead", "webhookManage")}
        state={{ status: "ready" }}
        onSubmit={onSubmit}
      />);
    });

    const submit = async (
      operationId: string,
      values: Readonly<Record<string, string>>,
    ) => {
      const form = container.querySelector<HTMLFormElement>(
        `[aria-labelledby="admin-form-${operationId.replaceAll(".", "-")}-title"]`,
      )!;
      expect(form, operationId).not.toBeNull();
      for (const [name, value] of Object.entries(values)) {
        const field = form.elements.namedItem(name) as HTMLInputElement
          | HTMLTextAreaElement;
        field.value = value;
      }
      await act(async () => {
        form.dispatchEvent(new Event("submit", {
          bubbles: true,
          cancelable: true,
        }));
      });
    };

    await submit("webhookSubscription.create", {
      subscriptionId: "webhook-create",
      endpointUrl: "https://hooks.example.test/create",
      eventTypes: '["booking.created"]',
    });
    await submit("webhookSubscription.disable", {
      subscriptionId: "webhook-disable",
    });
    await submit("webhookSubscription.rotate", {
      subscriptionId: "webhook-rotate",
      overlapSeconds: "300",
    });
    await submit("webhookSubscription.test", {
      subscriptionId: "webhook-test",
    });

    expect(onSubmit.mock.calls).toEqual([
      ["webhookSubscription.create", {
        body: {
          subscriptionId: "webhook-create",
          endpointUrl: "https://hooks.example.test/create",
          eventTypes: ["booking.created"],
        },
      }],
      ["webhookSubscription.disable", {
        path: { subscriptionId: "webhook-disable" },
        body: {},
      }],
      ["webhookSubscription.rotate", {
        path: { subscriptionId: "webhook-rotate" },
        body: { overlapSeconds: 300 },
      }],
      ["webhookSubscription.test", {
        path: { subscriptionId: "webhook-test" },
        body: {},
      }],
    ]);
  });

  test("submits notification template disable through its public operation", async () => {
    const page = DELIVERY_ADMIN_PAGES.find(
      ({ id }) => id === "notification-templates",
    )!;
    const onSubmit = vi.fn(async () => {});
    const { container, root } = createTestRoot();
    await act(async () => {
      root.render(<CoreAdminPage
        page={page}
        capabilities={capabilities("notificationRead", "notificationManage")}
        state={{ status: "ready" }}
        onSubmit={onSubmit}
      />);
    });

    const form = container.querySelector<HTMLFormElement>(
      '[aria-labelledby="admin-form-notificationTemplate-disable-title"]',
    );
    expect(form).not.toBeNull();
    const templateId = form!.elements.namedItem("templateId") as HTMLInputElement;
    templateId.value = "stage-five-browser-template";
    await act(async () => {
      form!.dispatchEvent(new Event("submit", {
        bubbles: true,
        cancelable: true,
      }));
    });

    expect(onSubmit).toHaveBeenCalledWith("notificationTemplate.disable", {
      path: { templateId: "stage-five-browser-template" },
      body: {},
    });
  });

  test("reads and inspects a webhook through path-bound public queries", async () => {
    const page = DELIVERY_ADMIN_PAGES.find(({ id }) => id === "webhooks")!;
    const onQuery = vi.fn(async () => {});
    const { container, root } = createTestRoot();
    await act(async () => {
      root.render(<CoreAdminPage
        page={page}
        capabilities={capabilities("webhookRead")}
        state={{ status: "ready" }}
        onQuery={onQuery}
      />);
    });

    for (const [operationId, subscriptionId] of [
      ["webhookSubscription.read", "webhook-read"],
      ["webhookSubscription.inspect", "webhook-inspect"],
    ] as const) {
      const form = container.querySelector<HTMLFormElement>(
        `[aria-labelledby="admin-query-${operationId.replaceAll(".", "-")}-title"]`,
      )!;
      expect(form, operationId).not.toBeNull();
      const field = form.elements.namedItem("subscriptionId") as HTMLInputElement;
      field.value = subscriptionId;
      await act(async () => {
        form.dispatchEvent(new Event("submit", {
          bubbles: true,
          cancelable: true,
        }));
      });
    }

    expect(onQuery.mock.calls).toEqual([
      ["webhookSubscription.read", {
        path: { subscriptionId: "webhook-read" },
      }],
      ["webhookSubscription.inspect", {
        path: { subscriptionId: "webhook-inspect" },
      }],
    ]);
    expect(container.textContent).not.toContain("Create webhook subscription");
    expect(container.textContent).not.toContain("Rotate webhook secret");
  });
});
