import type { ReferenceDeliveryRuntime } from "@reserbase/server";
import { describe, expect, test, vi } from "vitest";

import {
  createReferencePaymentCallbackPost,
} from "../app/api/reserbase/payments/callback/route.js";

const MAX_CALLBACK_BODY_BYTES = 65_536;
const CALLBACK_URL = "https://example.test/api/reserbase/payments/callback";
const SIGNATURE_HEADER = "x-reserbase-payment-signature";

function callbackHarness(
  acceptImplementation: (
    input: Readonly<{ body: Uint8Array; signature: string }>,
  ) => Promise<unknown> = async () => Object.freeze({
    providerEventId: "callback-event",
    state: "PENDING",
  }),
) {
  const accept = vi.fn(acceptImplementation);
  const runtime = Object.freeze({
    callbackIngress: Object.freeze({ accept }),
  }) as unknown as ReferenceDeliveryRuntime;
  const resolveRuntime = vi.fn(async () => runtime);
  return Object.freeze({
    accept,
    post: createReferencePaymentCallbackPost(resolveRuntime),
    resolveRuntime,
  });
}

function callbackRequest(input: Readonly<{
  body?: BodyInit | null;
  contentLength?: string;
  signal?: AbortSignal;
}> = {}) {
  return new Request(CALLBACK_URL, {
    method: "POST",
    headers: {
      ...(input.contentLength === undefined
        ? {}
        : { "content-length": input.contentLength }),
      [SIGNATURE_HEADER]: "valid-signature",
    },
    ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit & { duplex?: "half" });
}

function trackedByteStream(chunks: readonly Uint8Array[], options: Readonly<{
  errorAtPull?: number;
}> = {}) {
  const consumedChunkIndexes: number[] = [];
  const cancelReasons: unknown[] = [];
  let pullIndex = 0;
  const source: UnderlyingByteSource = {
    type: "bytes",
    pull(controller) {
      if (options.errorAtPull === pullIndex) {
        pullIndex += 1;
        controller.error(new Error("private reader failure"));
        return;
      }
      if (pullIndex >= chunks.length) {
        controller.close();
        return;
      }
      const index = pullIndex;
      pullIndex += 1;
      consumedChunkIndexes.push(index);
      controller.enqueue(chunks[index]!.slice());
    },
    cancel(reason) {
      cancelReasons.push(reason);
    },
  };
  return Object.freeze({
    cancelReasons,
    consumedChunkIndexes,
    stream: new ReadableStream(source),
  });
}

async function expectCallbackError(response: Response, status = 400) {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual({
    error: { code: "PROVIDER_WEBHOOK_INVALID" },
  });
}

describe("reference payment callback route", () => {
  test("rejects an empty body before resolving the delivery runtime", async () => {
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest());

    await expectCallbackError(response);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
    expect(harness.accept).not.toHaveBeenCalled();
  });

  test("rejects a cancelled callback before resolving the delivery runtime", async () => {
    const controller = new AbortController();
    controller.abort();
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest({
      body: new Uint8Array([1]),
      signal: controller.signal,
    }));

    await expectCallbackError(response);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
  });

  test("forwards exactly 65,536 bytes once as one isolated Uint8Array", async () => {
    const source = new Uint8Array(MAX_CALLBACK_BODY_BYTES);
    source[0] = 17;
    source[source.byteLength - 1] = 29;
    let acceptedBody: Uint8Array | undefined;
    let acceptedSignature: string | undefined;
    const harness = callbackHarness(async (input) => {
      acceptedBody = input.body;
      acceptedSignature = input.signature;
      return Object.freeze({ providerEventId: "exact-limit", state: "PENDING" });
    });

    const response = await harness.post(callbackRequest({
      body: source,
      contentLength: String(MAX_CALLBACK_BODY_BYTES),
    }));

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      eventId: "exact-limit",
      state: "PENDING",
    });
    expect(harness.resolveRuntime).toHaveBeenCalledTimes(1);
    expect(harness.accept).toHaveBeenCalledTimes(1);
    expect(acceptedBody).toBeInstanceOf(Uint8Array);
    expect(acceptedBody).not.toBe(source);
    expect(acceptedBody?.byteLength).toBe(MAX_CALLBACK_BODY_BYTES);
    expect(acceptedBody).toEqual(source);
    expect(acceptedSignature).toBe("valid-signature");

    source.fill(41);
    expect(acceptedBody?.[0]).toBe(17);
    expect(acceptedBody?.[MAX_CALLBACK_BODY_BYTES - 1]).toBe(29);
  });

  test("rejects an oversized valid Content-Length before reading the body", async () => {
    const tracked = trackedByteStream([new Uint8Array([1])]);
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest({
      body: tracked.stream,
      contentLength: String(MAX_CALLBACK_BODY_BYTES + 1),
    }));

    await expectCallbackError(response);
    expect(tracked.consumedChunkIndexes).toEqual([]);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
    expect(harness.accept).not.toHaveBeenCalled();
  });

  test.each([
    ["smaller", "1"],
    ["invalid", "not-a-length"],
    ["missing", undefined],
  ] as const)(
    "does not let a %s Content-Length bypass the streamed byte limit",
    async (_label, contentLength) => {
      const tracked = trackedByteStream([
        new Uint8Array(MAX_CALLBACK_BODY_BYTES),
        new Uint8Array([1]),
      ]);
      const harness = callbackHarness();

      const response = await harness.post(callbackRequest({
        body: tracked.stream,
        ...(contentLength === undefined ? {} : { contentLength }),
      }));

      await expectCallbackError(response);
      expect(tracked.consumedChunkIndexes).toEqual([0, 1]);
      expect(tracked.cancelReasons).toHaveLength(1);
      expect(harness.resolveRuntime).not.toHaveBeenCalled();
      expect(harness.accept).not.toHaveBeenCalled();
    },
  );

  test("cancels a chunked body immediately when byte 65,537 arrives", async () => {
    const tracked = trackedByteStream([
      new Uint8Array(MAX_CALLBACK_BODY_BYTES),
      new Uint8Array([1]),
    ]);
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest({
      body: tracked.stream,
    }));

    await expectCallbackError(response);
    expect(tracked.consumedChunkIndexes).toEqual([0, 1]);
    expect(tracked.cancelReasons).toHaveLength(1);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
    expect(harness.accept).not.toHaveBeenCalled();
  });

  test("does not consume a later chunk after the body crosses the limit", async () => {
    const tracked = trackedByteStream([
      new Uint8Array(MAX_CALLBACK_BODY_BYTES),
      new Uint8Array([1]),
      new Uint8Array([2]),
    ]);
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest({
      body: tracked.stream,
    }));

    await expectCallbackError(response);
    expect(tracked.consumedChunkIndexes).toEqual([0, 1]);
    expect(tracked.cancelReasons).toHaveLength(1);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
    expect(harness.accept).not.toHaveBeenCalled();
  });

  test("maps a reader error to a stable callback error without ingress", async () => {
    const tracked = trackedByteStream([
      new Uint8Array([1]),
    ], { errorAtPull: 1 });
    const harness = callbackHarness();

    const response = await harness.post(callbackRequest({
      body: tracked.stream,
    }));

    await expectCallbackError(response);
    expect(tracked.consumedChunkIndexes).toEqual([0]);
    expect(harness.resolveRuntime).not.toHaveBeenCalled();
    expect(harness.accept).not.toHaveBeenCalled();
  });

  test.each([
    ["PROVIDER_WEBHOOK_INVALID", 400],
    ["AUTHORIZATION_DENIED", 403],
    ["OUTBOX_EVENT_CONFLICT", 409],
  ] as const)("maps ingress %s errors without exposing details", async (
    code,
    status,
  ) => {
    const harness = callbackHarness(async () => {
      throw Object.assign(new Error("private provider detail"), { code });
    });

    const response = await harness.post(callbackRequest({
      body: new Uint8Array([1]),
    }));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: { code } });
    expect(harness.resolveRuntime).toHaveBeenCalledTimes(1);
    expect(harness.accept).toHaveBeenCalledTimes(1);
  });

  test("maps an unexpected ingress failure to the stable unavailable code", async () => {
    const harness = callbackHarness(async () => {
      throw new Error("private provider detail");
    });

    const response = await harness.post(callbackRequest({
      body: new Uint8Array([1]),
    }));

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: { code: "PAYMENT_CALLBACK_UNAVAILABLE" },
    });
  });
});
