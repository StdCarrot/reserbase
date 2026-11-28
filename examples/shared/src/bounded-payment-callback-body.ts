import { readBoundedRequestBody, RequestBodyError } from "@reserbase/core";

export const MAX_PAYMENT_CALLBACK_BODY_BYTES = 65_536;

export class BoundedRequestBodyError extends Error {
  constructor(cause?: unknown) {
    super("The request body is invalid.", cause === undefined ? {} : { cause });
    this.name = "BoundedRequestBodyError";
  }
}

export async function readBoundedPaymentCallbackBody(
  request: Request,
): Promise<Uint8Array> {
  try {
    return await readBoundedRequestBody(request, MAX_PAYMENT_CALLBACK_BODY_BYTES, undefined, {
      invalidContentLength: "ignore",
    });
  } catch (error) {
    if (error instanceof RequestBodyError) throw new BoundedRequestBodyError(error);
    throw error;
  }
}
