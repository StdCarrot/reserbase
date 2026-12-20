import { expect, test, vi } from "vitest";

import { fillMeetingRoomForm, waitForEmptyBrowserInventory, withBrowserCleanup } from "./browser-harness.ts";

const fields = [
  ["resourceId", "Resource identifier", "meeting-room"],
  ["capacity", "Capacity as JSON", '{"state":"VALUE","value":1}'],
] as const;

test("meeting-room form checks labels and waits for enabled controls before using them", () => {
  const browser = vi.fn<(...args: string[]) => string>()
    .mockReturnValueOnce("Resource identifier\n")
    .mockReturnValueOnce("Capacity as JSON\n");
  fillMeetingRoomForm(browser, "admin-form-resource-create", fields);
  expect(browser.mock.calls).toEqual([
    ["get", "text", 'label[for="admin-form-resource-create-resourceId"]'],
    ["get", "text", 'label[for="admin-form-resource-create-capacity"]'],
    ["wait", "#admin-form-resource-create-resourceId:enabled"],
    ["fill", "#admin-form-resource-create-resourceId:enabled", "meeting-room"],
    ["wait", "#admin-form-resource-create-capacity:enabled"],
    ["fill", "#admin-form-resource-create-capacity:enabled", '{"state":"VALUE","value":1}'],
    ["wait", 'form[aria-labelledby="admin-form-resource-create-title"] button[type=submit]:enabled'],
    ["click", 'form[aria-labelledby="admin-form-resource-create-title"] button[type=submit]:enabled'],
  ]);
});

test("meeting-room form rejects a changed label before entering any value", () => {
  const browser = vi.fn<(...args: string[]) => string>()
    .mockReturnValueOnce("Resource identifier")
    .mockReturnValueOnce("Capacity as JSON (optional)");
  expect(() => fillMeetingRoomForm(browser, "admin-form-resource-create", fields))
    .toThrow('Expected the accessible label "Capacity as JSON"');
  expect(browser.mock.calls.every(([command]) => command === "get")).toBe(true);
});

const inventory = (sessions: string[]) => JSON.stringify({ success: true, data: { sessions } });

test("browser teardown waits for an empty inventory after a delayed session disappears", async () => {
  const read = vi.fn<(timeout: number) => Promise<string>>()
    .mockResolvedValueOnce(inventory(["owned-session"]))
    .mockResolvedValueOnce(inventory([]));

  await waitForEmptyBrowserInventory(read, 1_000);
  expect(read).toHaveBeenCalledTimes(2);
  const [initial, retry] = read.mock.calls.map(([timeout]) => timeout);
  expect(retry).toBeGreaterThan(0);
  expect(retry).toBeLessThan(initial);
});

test("browser teardown rejects a session that remains active past its deadline", async () => {
  const read = vi.fn<(timeout: number) => Promise<string>>().mockResolvedValue(inventory(["owned-session"]));

  await expect(waitForEmptyBrowserInventory(read, 25)).rejects.toThrow("browser session remains active");
  expect(read).toHaveBeenCalledWith(25);
});

test.each([
  ["failed", '{"success":false,"data":{"sessions":[]}}', "did not return a session list"],
  ["malformed", '{"success":true,"data":{"sessions":0}}', "did not return a session list"],
  ["invalid JSON", "invalid inventory", "returned invalid JSON"],
])("browser teardown rejects %s inventory", async (_case, response, message) => {
  const read = vi.fn().mockResolvedValue(response);
  await expect(waitForEmptyBrowserInventory(read)).rejects.toThrow(message);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a browser flow failure and a cleanup failure are both retained", async () => {
  const failure = new Error("flow failed");
  const cleanupFailure = new Error("cleanup failed");

  await expect(withBrowserCleanup(
    vi.fn().mockRejectedValue(failure),
    vi.fn().mockRejectedValue(cleanupFailure),
  )).rejects.toMatchObject({ errors: [failure, cleanupFailure] });
});
