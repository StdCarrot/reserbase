import { referenceNextReserbase } from "../../../../../src/reserbase.js";

export const runtime = "nodejs";

const handlers = referenceNextReserbase.authRouteHandlers;
if (handlers === undefined) {
  throw new TypeError("Reference OAuth route handlers are unavailable.");
}

export const {
  GET,
  POST,
  PUT,
  PATCH,
  DELETE,
  HEAD,
  OPTIONS,
} = handlers;
