import { createMeetingRoomHost } from "./reserbase.js";

const key = Symbol.for("@reserbase/example-meeting-room");
const application = globalThis as typeof globalThis & { [key]: ReturnType<typeof createMeetingRoomHost> | undefined };
export const meetingRoom = application[key] ??= createMeetingRoomHost();
