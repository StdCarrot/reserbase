export const MAX_PAYMENT_CALLBACK_BODY_BYTES = 65_536;

export class BoundedRequestBodyError extends Error {
  constructor(cause?: unknown) {
    super("The request body is invalid.", cause === undefined ? {} : { cause });
    this.name = "BoundedRequestBodyError";
  }
}

function declaredLengthExceedsLimit(value: string, limit: number) {
  if (!/^\d+$/u.test(value)) return false;
  const normalized = value.replace(/^0+(?=\d)/u, "");
  const maximum = String(limit);
  return normalized.length > maximum.length
    || (normalized.length === maximum.length && normalized > maximum);
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
) {
  try {
    await reader.cancel();
  } catch {
    // The body is already rejected. Cancellation failures are not public.
  }
}

export async function readBoundedPaymentCallbackBody(
  request: Request,
): Promise<Uint8Array> {
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null
    && declaredLengthExceedsLimit(
      declaredLength,
      MAX_PAYMENT_CALLBACK_BODY_BYTES,
    )
  ) {
    throw new BoundedRequestBodyError();
  }

  const body = request.body;
  if (body === null) return new Uint8Array(0);

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch (error) {
    throw new BoundedRequestBodyError(error);
  }

  const bytes = new Uint8Array(MAX_PAYMENT_CALLBACK_BODY_BYTES);
  let byteLength = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      if (
        !(chunk instanceof Uint8Array)
        || chunk.byteLength > MAX_PAYMENT_CALLBACK_BODY_BYTES - byteLength
      ) {
        await cancelReader(reader);
        throw new BoundedRequestBodyError();
      }
      bytes.set(chunk, byteLength);
      byteLength += chunk.byteLength;
    }
  } catch (error) {
    if (error instanceof BoundedRequestBodyError) throw error;
    throw new BoundedRequestBodyError(error);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader cleanup details do not cross the callback boundary.
    }
  }

  return byteLength === bytes.byteLength ? bytes : bytes.slice(0, byteLength);
}
