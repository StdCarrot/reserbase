import { createExampleProductionHost } from "@reserbase/example-shared";

export function createAcademyProductionHost(env?: NodeJS.ProcessEnv) {
  return createExampleProductionHost({
    scenario: "academy",
    ...(env === undefined ? {} : { env }),
  });
}

export const academyComposition = createAcademyProductionHost();
export const academyReserbase = academyComposition.next;
