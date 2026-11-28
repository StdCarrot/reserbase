const requestBodyDeadlineMilliseconds = 10_000;

const failures = {
  REQUEST_BODY_TOO_LARGE: [413, "The request body exceeds the public limit."],
  REQUEST_BODY_TIMEOUT: [408, "The request body was not received in time."],
  REQUEST_BODY_ABORTED: [408, "The request body was interrupted."],
  REQUEST_BODY_INVALID: [400, "The request body could not be read."],
} as const;

export class RequestBodyError extends Error {
  readonly status: number;

  constructor(
    readonly code: keyof typeof failures,
    options?: ErrorOptions,
  ) {
    const [status, message] = failures[code];
    super(message, options);
    this.name = "RequestBodyError";
    this.status = status;
  }
}

export async function readBoundedRequestBody(
  request: Request,
  maximumBytes: number,
  deadlineMilliseconds = requestBodyDeadlineMilliseconds,
  options: Readonly<{ invalidContentLength?: "reject" | "ignore" }> = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get("content-length");
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const deadline = performance.now() + deadlineMilliseconds;
  let interruption: RequestBodyError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function interrupt(error: RequestBodyError) {
    interruption ??= error;
    void reader?.cancel(interruption).catch(() => undefined);
  }

  function abort() {
    interrupt(new RequestBodyError("REQUEST_BODY_ABORTED"));
  }

  function timeout() {
    interrupt(new RequestBodyError("REQUEST_BODY_TIMEOUT"));
  }

  try {
    if (request.bodyUsed) throw new RequestBodyError("REQUEST_BODY_INVALID");
    reader = request.body?.getReader();
    if (declared !== null) {
      if (/^\d+$/u.test(declared)) {
        if (Number(declared) > maximumBytes) throw new RequestBodyError("REQUEST_BODY_TOO_LARGE");
      } else if (options.invalidContentLength !== "ignore") {
        throw new RequestBodyError("REQUEST_BODY_INVALID");
      }
    }
    if (request.signal.aborted) throw new RequestBodyError("REQUEST_BODY_ABORTED");
    if (reader === undefined) return new Uint8Array(0);

    request.signal.addEventListener("abort", abort, { once: true });
    timer = setTimeout(timeout, deadlineMilliseconds);
    let bytes = new Uint8Array(0);
    let length = 0;
    for (;;) {
      const chunk = await reader.read();
      if (interruption !== undefined) throw interruption;
      if (performance.now() >= deadline) throw new RequestBodyError("REQUEST_BODY_TIMEOUT");
      if (chunk.done) return bytes.subarray(0, length);
      if (!(chunk.value instanceof Uint8Array)) throw new RequestBodyError("REQUEST_BODY_INVALID");
      const nextLength = length + chunk.value.byteLength;
      if (nextLength > maximumBytes) throw new RequestBodyError("REQUEST_BODY_TOO_LARGE");
      if (nextLength > bytes.byteLength) {
        const capacity = Math.min(maximumBytes, Math.max(nextLength, bytes.byteLength * 2));
        const expanded = new Uint8Array(capacity);
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(chunk.value, length);
      length = nextLength;
    }
  } catch (error) {
    const failure = interruption
      ?? (error instanceof RequestBodyError
        ? error
        : new RequestBodyError("REQUEST_BODY_INVALID", { cause: error }));
    if (interruption === undefined) interrupt(failure);
    throw failure;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
    reader?.releaseLock();
  }
}
