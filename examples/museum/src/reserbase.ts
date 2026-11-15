import { createExampleProductionHost } from "@reserbase/example-shared";

const key = Symbol.for("@reserbase/example-museum/host");
const hosts = globalThis as typeof globalThis & {
  [key: symbol]: ReturnType<typeof createExampleProductionHost> | undefined;
};

export const museumComposition = hosts[key] ??= createExampleProductionHost({
  scenario: "museum",
});
export const museumReserbase = museumComposition.next;
