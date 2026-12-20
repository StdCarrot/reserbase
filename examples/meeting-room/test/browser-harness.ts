import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export function fillMeetingRoomForm(
  browser: (...args: string[]) => string,
  formId: string,
  fields: readonly (readonly [name: string, label: string, value: string])[],
) {
  for (const [name, label] of fields) {
    const selector = `label[for="${formId}-${name}"]`;
    assert(browser("get", "text", selector).trim() === label,
      `Expected the accessible label ${JSON.stringify(label)} for ${formId}-${name}.`);
  }
  for (const [name, , value] of fields) {
    const input = `#${formId}-${name}:enabled`;
    browser("wait", input);
    browser("fill", input, value);
  }
  const submit = `form[aria-labelledby="${formId}-title"] button[type=submit]:enabled`;
  browser("wait", submit);
  browser("click", submit);
}

export async function waitForEmptyBrowserInventory(
  readInventory: (timeoutMilliseconds: number) => Promise<string>,
  timeoutMilliseconds = 5_000,
) {
  const deadline = performance.now() + timeoutMilliseconds;
  let remaining = timeoutMilliseconds;
  while (remaining >= 1) {
    const output = await readInventory(Math.floor(remaining));
    let inventory: { success?: unknown; data?: { sessions?: unknown } } | null;
    try {
      inventory = JSON.parse(output);
    } catch {
      throw new Error("Meeting-room browser inventory returned invalid JSON.");
    }
    assert(inventory?.success === true && Array.isArray(inventory.data?.sessions),
      "Meeting-room browser inventory did not return a session list.");
    if (inventory.data.sessions.length === 0) return;

    remaining = deadline - performance.now();
    if (remaining >= 1) await delay(Math.min(100, remaining));
    remaining = deadline - performance.now();
  }
  throw new Error("Meeting-room browser session remains active after the teardown deadline.");
}

export async function withBrowserCleanup<T>(run: () => Promise<T>, cleanup: () => void | Promise<void>) {
  let result: T;
  try {
    result = await run();
  } catch (failure) {
    try {
      await cleanup();
    } catch (cleanupFailure) {
      throw new AggregateError([failure, cleanupFailure], "Meeting-room browser flow and cleanup failed.");
    }
    throw failure;
  }
  await cleanup();
  return result;
}
