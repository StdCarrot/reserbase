import { createExampleProductionHost } from "@reserbase/example-shared";

import { clinicDatabaseExtensions, prepareClinicBooking } from "./release-clinic.ts";

export function createClinicHost(env?: NodeJS.ProcessEnv) {
  const environment = env ?? process.env;
  const observePrivacy = environment.RESERBASE_EXAMPLE_ACCEPTANCE === "1"
    && environment.RESERBASE_EXAMPLE_SCENARIO_ID === "CL-06";
  return createExampleProductionHost({
    scenario: "clinic", extensions: clinicDatabaseExtensions, preparePublicCreation: prepareClinicBooking, env,
    ...(observePrivacy ? {
      diagnostics: {
        logger(entry) {
          process.stdout.write(`Clinic request diagnostic ${JSON.stringify(entry)}\n`);
        },
      },
    } : {}),
  });
}
