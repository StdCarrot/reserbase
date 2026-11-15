import { createExampleProductionHost } from "@reserbase/example-shared";

export const salonComposition = createExampleProductionHost({ scenario: "salon" });
export const salonReserbase = salonComposition.next;
