/** @vitest-environment happy-dom */

import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { MuseumBrowserApp } from "../../../examples/museum/src/browser-app.js";
import { SalonBrowserApp } from "../../../examples/salon/src/browser-app.js";

const slot = {
  startInstant: "2030-06-01T10:00:00.000Z",
  endInstant: "2030-06-01T11:00:00.000Z",
  displayTimeZone: "UTC",
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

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

test("Salon retries an ambiguous create with the same key and displays the returned booking without a read", async () => {
  const keys: (string | null)[] = [];
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "GET") return Response.json([slot]);
    keys.push(request.headers.get("idempotency-key"));
    if (keys.length === 1) throw new TypeError("Connection closed");
    return Response.json({
      bookingId: "created-salon-booking",
      status: "CONFIRMED",
      allocations: [{ targetId: "stylist-eligible" }],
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
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(container.textContent).toContain("created-salon-booking");
});

test.each([
  { host: "Salon", component: <SalonBrowserApp />, search: "Check availability", secondOffering: "automatic" },
  { host: "Museum", component: <MuseumBrowserApp />, search: "Find admission times", secondOffering: "open-gallery-tour" },
])("$host discards availability after a change of offering", async ({ host, component, search, secondOffering }) => {
  let respond!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; }));
  vi.stubGlobal("fetch", fetch);
  await render(component);
  if (host === "Museum") container.querySelector<HTMLInputElement>('input[type="date"]')!.value = "2030-06-01";
  await click(search);
  expect(fetch).toHaveBeenCalledTimes(1);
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
