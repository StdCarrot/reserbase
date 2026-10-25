import { referenceReserbase } from "../../../../../src/reserbase.js";
import type { ReferenceDeliveryRuntime } from "../../../../../src/delivery-runtime.js";
import {
  BoundedRequestBodyError,
  readBoundedPaymentCallbackBody,
} from "../../../../../src/bounded-request-body.js";

export const runtime = "nodejs";

function errorResponse(status: number, code: string) {
  return Response.json({ error: { code } }, { status });
}

function stableCode(error: unknown) {
  return typeof error === "object"
    && error !== null
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : null;
}

export function createReferencePaymentCallbackPost(
  resolveRuntime: () => Promise<ReferenceDeliveryRuntime>,
) {
  if (typeof resolveRuntime !== "function") {
    throw new TypeError("Reference payment callback runtime is invalid.");
  }
  return async (request: Request) => {
    const signature = request.headers.get("x-reserbase-payment-signature");
    if (signature === null || signature.length === 0) {
      return errorResponse(400, "PROVIDER_WEBHOOK_INVALID");
    }
    let body: Uint8Array;
    try {
      body = await readBoundedPaymentCallbackBody(request);
    } catch (error) {
      if (error instanceof BoundedRequestBodyError) {
        return errorResponse(400, "PROVIDER_WEBHOOK_INVALID");
      }
      throw error;
    }
    if (body.byteLength === 0) {
      return errorResponse(400, "PROVIDER_WEBHOOK_INVALID");
    }
    try {
      const accepted = await (
        await resolveRuntime()
      ).callbackIngress.accept({ body, signature });
      return Response.json({
        eventId: accepted.eventId,
        state: accepted.state,
      }, { status: 202 });
    } catch (error) {
      const code = stableCode(error);
      if (code === "PROVIDER_WEBHOOK_INVALID") {
        return errorResponse(400, code);
      }
      if (code === "AUTHORIZATION_DENIED") {
        return errorResponse(403, code);
      }
      if (code === "OUTBOX_EVENT_CONFLICT") {
        return errorResponse(409, code);
      }
      return errorResponse(503, "PAYMENT_CALLBACK_UNAVAILABLE");
    }
  };
}

export const POST = createReferencePaymentCallbackPost(
  referenceReserbase.resolveDeliveryRuntime,
);
