import { createExampleProductionHost } from "@reserbase/example-shared";

export function createMeetingRoomHost(env?: NodeJS.ProcessEnv) {
  return createExampleProductionHost({ scenario: "meeting-room", env });
}
