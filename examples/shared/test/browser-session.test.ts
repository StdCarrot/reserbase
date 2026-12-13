import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { createBrowserSessionObserver } from "../src/browser-session.js";

const initialGeneration = "A".repeat(43);
const replacementGeneration = "B".repeat(43);

function browser() {
  const window = Object.assign(new EventTarget(), {
    location: { origin: "https://example.test" },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("fetch", fetch);
  return { fetch, window };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("keeps a visible session hidden after throttling until a fresh generation is checked", async () => {
  const { fetch } = browser();
  fetch
    .mockResolvedValueOnce(Response.json({ generation: initialGeneration }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "6" } }))
    .mockResolvedValueOnce(Response.json({ generation: replacementGeneration }));
  const observer = createBrowserSessionObserver("/api/reserbase/v1");
  const unsubscribe = observer.subscribe(vi.fn());

  await vi.advanceTimersByTimeAsync(0);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: initialGeneration });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(observer.getSnapshot()).toEqual({ checking: true, generation: initialGeneration });
  await vi.advanceTimersByTimeAsync(5_999);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(observer.getSnapshot().checking).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: replacementGeneration });

  unsubscribe();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test("revalidates on focus during a polling backoff and resumes visible checks after recovery", async () => {
  const { fetch, window } = browser();
  fetch
    .mockResolvedValueOnce(Response.json({ generation: initialGeneration }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "60" } }))
    .mockResolvedValueOnce(Response.json({ generation: replacementGeneration }))
    .mockRejectedValueOnce(new TypeError("Connection interrupted"))
    .mockResolvedValueOnce(Response.json({ generation: "anonymous" }));
  const observer = createBrowserSessionObserver("/api/reserbase/v1");
  const unsubscribe = observer.subscribe(vi.fn());

  await vi.advanceTimersByTimeAsync(2_000);
  expect(observer.getSnapshot().checking).toBe(true);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: replacementGeneration });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(observer.getSnapshot()).toEqual({ checking: true, generation: replacementGeneration });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: "anonymous" });
  expect(fetch).toHaveBeenCalledTimes(5);

  unsubscribe();
});

test("hides the current session when a stalled poll expires and uses the next generation", async () => {
  const { fetch } = browser();
  const stalled = Promise.withResolvers<Response>();
  const current = Promise.withResolvers<Response>();
  fetch
    .mockResolvedValueOnce(Response.json({ generation: initialGeneration }))
    .mockReturnValueOnce(stalled.promise)
    .mockReturnValueOnce(current.promise);
  const observer = createBrowserSessionObserver("/api/reserbase/v1");
  const unsubscribe = observer.subscribe(vi.fn());

  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: initialGeneration });
  await vi.advanceTimersByTimeAsync(4_000);
  expect((fetch.mock.calls[1]?.[0] as Request).signal.aborted).toBe(true);
  expect(observer.getSnapshot().checking).toBe(true);

  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetch).toHaveBeenCalledTimes(3);
  current.resolve(Response.json({ generation: replacementGeneration }));
  await vi.advanceTimersByTimeAsync(0);
  stalled.resolve(Response.json({ generation: initialGeneration }));
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.getSnapshot()).toEqual({ checking: false, generation: replacementGeneration });

  unsubscribe();
});
