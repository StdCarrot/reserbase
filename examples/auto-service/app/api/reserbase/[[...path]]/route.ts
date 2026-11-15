import { autoServiceReserbase } from "../../../../src/reserbase.js";

export const runtime = "nodejs";

export const {
  GET,
  POST,
  PUT,
  PATCH,
  DELETE,
  HEAD,
  OPTIONS,
} = autoServiceReserbase;
