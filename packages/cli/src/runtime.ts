import { createInstallationDiagnostics } from "./config/diagnostics.js";

export { createInstallationDiagnostics };
export type InstallationDiagnostics = ReturnType<typeof createInstallationDiagnostics>;
export { createInstallationDataSource } from "./config/data-source.js";
export { resolveInstallationConfig } from "./config/load-config.js";
