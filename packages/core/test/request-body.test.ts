import { describe, expect, test, vi } from "vitest";

import { readBoundedRequestBody } from "../src/http/request-body.js";

function request(body: ReadableStream<Uint8Array>, init: RequestInit = {}) {
  const options = { method: "POST", body, duplex: "half", ...init };
  return new Request("https://example.test", options);
}

describe("bounded request body reads", () => {
  test("preserves UTF-8 bytes divided across chunks at the byte limit", async () => {
    const bytes = new TextEncoder().encode("aé");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 2));
        controller.enqueue(bytes.subarray(2));
        controller.close();
      },
    });

    await expect(readBoundedRequestBody(request(stream), 3)).resolves.toEqual(bytes);
    expect(stream.locked).toBe(false);
  });

  test("cancels a stream when its bytes exceed the configured capacity", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("tea"));
      },
      cancel,
    });

    await expect(readBoundedRequestBody(request(stream), 2)).rejects.toMatchObject({
      code: "REQUEST_BODY_TOO_LARGE",
      status: 413,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  test("returns when the read deadline expires while cancellation is pending", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const stream = new ReadableStream<Uint8Array>({ cancel });

    await expect(readBoundedRequestBody(request(stream), 3, 15)).rejects.toMatchObject({
      code: "REQUEST_BODY_TIMEOUT",
      status: 408,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  test("cleans up when the caller aborts while reading", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const controller = new AbortController();
    const reading = readBoundedRequestBody(request(stream, { signal: controller.signal }), 3);

    controller.abort();

    await expect(reading).rejects.toMatchObject({
      code: "REQUEST_BODY_ABORTED",
      status: 408,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  test("retains the cause of a failed stream read", async () => {
    const cause = new Error("The source closed unexpectedly.");
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(cause);
      },
    });

    await expect(readBoundedRequestBody(request(stream), 3)).rejects.toMatchObject({
      code: "REQUEST_BODY_INVALID",
      status: 400,
      cause,
    });
    expect(stream.locked).toBe(false);
  });
});
