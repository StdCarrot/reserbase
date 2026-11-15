import { createExampleProductionHost } from "@reserbase/example-shared";

import { clinicDatabaseExtensions, prepareClinicBooking } from "./release-clinic.ts";

export function createClinicHost(env?: NodeJS.ProcessEnv) {
  return createExampleProductionHost({
    scenario: "clinic", extensions: clinicDatabaseExtensions, preparePublicCreation: prepareClinicBooking, env,
  });
}
