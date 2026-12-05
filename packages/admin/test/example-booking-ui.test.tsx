/** @vitest-environment happy-dom */

import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { AcademyBrowserApp } from "../../../examples/academy/src/browser-app.js";
import { MuseumBrowserApp } from "../../../examples/museum/src/browser-app.js";
import { SalonBrowserApp } from "../../../examples/salon/src/browser-app.js";

const slot = {
  startInstant: "2030-06-01T10:00:00.000Z",
  endInstant: "2030-06-01T11:00:00.000Z",
  allocationStartInstant: "2030-06-01T10:00:00.000Z",
  allocationEndInstant: "2030-06-01T11:00:00.000Z",
  displayTimeZone: "UTC",
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const initialGeneration = "A".repeat(43);

function browserSession(request: Request, generation = initialGeneration) {
  if (new URL(request.url).pathname.endsWith("/browser-session")) return Response.json({ generation });
  return undefined;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});

async function render(component: ReactNode) {
  await act(async () => root.render(component));
}

async function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find(({ textContent }) => textContent?.trim() === label)!;
  await act(async () => button.click());
}

test("Salon retries an ambiguous create with the same key and keeps the receipt through a failed details read", async () => {
  const keys: (string | null)[] = [];
  let finishDetails!: (response: Response) => void;
  let reads = 0;
  const fetch = vi.fn(async (request: Request) => {
    const session = browserSession(request);
    if (session !== undefined) return session;
    if (request.method === "GET") {
      if (new URL(request.url).pathname.endsWith("/availability")) return Response.json([slot]);
      if (++reads === 1) return new Promise<Response>((resolve) => { finishDetails = resolve; });
      return Response.json({
        bookingId: "created-salon-booking",
        status: "CONFIRMED",
        allocations: [{ targetId: "stylist-eligible" }],
      });
    }
    keys.push(request.headers.get("idempotency-key"));
    if (keys.length === 1) throw new TypeError("Connection closed");
    return Response.json({
      bookingId: "created-salon-booking",
      status: "CONFIRMED",
      allocationIds: ["salon-allocation-id"],
      startInstant: slot.startInstant,
      endInstant: slot.endInstant,
      partySize: 1,
    });
  });
  vi.stubGlobal("fetch", fetch);
  await render(<SalonBrowserApp />);
  await click("Check availability");
  await click("Book appointment");
  expect(container.textContent).toContain("UNEXPECTED_ERROR");
  await click("Book appointment");
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(fetch.mock.calls.filter(([request]) => !browserSession(request))).toHaveLength(4);
  expect(container.textContent).toContain("created-salon-booking");
  expect(container.textContent).toContain("CONFIRMED");
  expect(container.textContent).toContain("Loading booking details");
  await act(async () => finishDetails(Response.json({
    code: "SERVICE_UNAVAILABLE",
    message: "Temporary failure",
    requestId: "request-details",
  }, { status: 503 })));
  expect(container.textContent).toContain("Booking saved. Details could not be loaded.");
  expect(container.textContent).toContain("created-salon-booking");
  await click("Refresh booking");
  expect(container.textContent).toContain("CONFIRMED · stylist-eligible");
  expect(container.textContent).not.toContain("Details could not be loaded");
  expect(keys).toHaveLength(2);
});

test.each([
  { host: "Salon", component: <SalonBrowserApp />, search: "Check availability", secondOffering: "automatic" },
  { host: "Museum", component: <MuseumBrowserApp />, search: "Find admission times", secondOffering: "open-gallery-tour" },
])("$host discards availability after a change of offering", async ({ host, component, search, secondOffering }) => {
  let respond!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => browserSession(request)
    ?? new Promise<Response>((resolve) => { respond = resolve; }));
  vi.stubGlobal("fetch", fetch);
  await render(component);
  if (host === "Museum") container.querySelector<HTMLInputElement>('input[type="date"]')!.value = "2030-06-01";
  await click(search);
  expect(fetch.mock.calls.filter(([request]) => !browserSession(request))).toHaveLength(1);
  const offerings = container.querySelector<HTMLSelectElement>(host === "Salon" ? 'select[data-control="mode"]' : "select")!;
  await act(async () => {
    offerings.value = secondOffering;
    offerings.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => respond(Response.json([slot])));
  const select = host === "Salon"
    ? container.querySelector<HTMLSelectElement>('select[data-control="start"]')
    : container.querySelectorAll("select").item(1);
  expect(select?.textContent ?? "").not.toContain("10:00");
});

test("Academy keeps a pending intent under one browser session and clears its receipt after a change", async () => {
  let generation = initialGeneration;
  const requests: Request[] = [];
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    const session = browserSession(request, generation);
    if (session !== undefined) return session;
    requests.push(request);
    if (requests.length === 1) throw new TypeError("Connection closed");
    return Response.json({ bookingId: "academy-receipt", status: "CONFIRMED", metadata: { internal: "private metadata" } });
  }));
  await render(<AcademyBrowserApp language="en" />);
  const submit = async () => {
    const field = container.querySelector<HTMLInputElement>('input[name="occurrence"]')!;
    field.value = "academy-occurrence";
    await act(async () => container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  };
  await submit();
  expect(container.textContent).toContain("UNEXPECTED_ERROR");
  await submit();
  expect(container.querySelector("output")?.textContent).toBe('{"bookingId":"academy-receipt","status":"CONFIRMED"}');
  expect(requests[0]?.headers.get("idempotency-key")).toBe(requests[1]?.headers.get("idempotency-key"));
  generation = "B".repeat(43);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(container.querySelector("output")?.textContent).toBe("");
  expect(container.querySelector<HTMLInputElement>('input[name="occurrence"]')?.value).toBe("");
  await submit();
  expect(requests[2]?.headers.get("x-reserbase-example-session")).toBe(generation);
  expect(requests[2]?.headers.get("idempotency-key")).not.toBe(requests[1]?.headers.get("idempotency-key"));
});

test("Salon retries confirmation of an eligible hold and updates its receipt", async () => {
  const keys: (string | null)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    const session = browserSession(request);
    if (session !== undefined) return session;
    const path = new URL(request.url).pathname;
    if (path.endsWith("/availability")) return Response.json([slot]);
    if (path.endsWith("/bookings")) {
      expect(await request.json()).toMatchObject({ serviceOfferingId: "salon-hold" });
      return Response.json({ bookingId: "salon-held", status: "HOLD" }, { status: 201 });
    }
    if (request.method === "GET") {
      return Response.json({
        bookingId: "salon-held", status: "HOLD", serviceOfferingId: "salon-hold",
        unmetRequirements: [], allocations: [{ targetId: "stylist-eligible" }],
      });
    }
    expect(path).toBe("/api/reserbase/v1/bookings/salon-held/confirm-hold");
    keys.push(request.headers.get("idempotency-key"));
    if (keys.length === 1) throw new TypeError("Connection closed");
    return Response.json({
      bookingId: "salon-held", status: "CONFIRMED", allocationIds: ["allocation-one"],
      startInstant: slot.startInstant, endInstant: slot.endInstant, partySize: 1,
    });
  }));
  await render(<SalonBrowserApp />);
  const mode = container.querySelector<HTMLSelectElement>('[data-control="mode"]')!;
  await act(async () => {
    mode.value = "hold";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await click("Check availability");
  await click("Book appointment");
  await click("Confirm hold");
  expect(container.textContent).toContain("HOLD · stylist-eligible");
  await click("Confirm hold");
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  expect(container.textContent).toContain("CONFIRMED · stylist-eligible");
});

test("Museum retries a party change within its session and discards a pending result after a session switch", async () => {
  let generation = initialGeneration;
  let settlePartyChange!: (response: Response) => void;
  const keys: (string | null)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    const session = browserSession(request, generation);
    if (session !== undefined) return session;
    const path = new URL(request.url).pathname;
    if (path.endsWith("/availability")) return Response.json([slot]);
    if (path.endsWith("/bookings")) return Response.json({ bookingId: "museum-admission", status: "CONFIRMED" });
    expect(path).toBe("/api/reserbase/v1/bookings/museum-admission/party-size");
    expect(request.headers.get("x-reserbase-example-session")).toBe(initialGeneration);
    keys.push(request.headers.get("idempotency-key"));
    if (keys.length === 1) throw new TypeError("Connection closed");
    return new Promise<Response>((resolve) => { settlePartyChange = resolve; });
  }));
  await render(<MuseumBrowserApp />);
  container.querySelector<HTMLInputElement>('input[type="date"]')!.value = "2030-06-01";
  await click("Find admission times");
  await click("Book admission");
  const change = container.querySelector<HTMLElement>('[aria-label="Change admission"]')!;
  change.querySelector<HTMLInputElement>("input")!.value = "2";
  await click("Change party size");
  await click("Change party size");
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
  generation = "B".repeat(43);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(container.textContent).not.toContain("museum-admission");
  await act(async () => settlePartyChange(Response.json({ status: "CONFIRMED" })));
  expect(container.textContent).not.toContain("Party size updated");
});
