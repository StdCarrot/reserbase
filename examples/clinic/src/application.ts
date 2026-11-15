import { createClinicHost } from "./reserbase.js";

const key = Symbol.for("@reserbase/example-clinic");
const application = globalThis as typeof globalThis & { [key]: ReturnType<typeof createClinicHost> | undefined };
export const clinic = application[key] ??= createClinicHost();
