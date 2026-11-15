import { meetingRoom } from "../../../../../src/application.js";

export const runtime = "nodejs";

const handlers = meetingRoom.next.authRouteHandlers;
if (handlers === undefined) throw new Error("Meeting room authentication routes are unavailable.");

export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } = handlers;
