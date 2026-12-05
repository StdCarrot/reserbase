import { AdminAppClient, type AdminAppProps } from "./admin-app.js";

export type { AdminClientSession, ExtensionAdminPageRegistration } from "./admin-app.js";

export function AdminApp({ initialState, ...props }: AdminAppProps) {
  // Only hydrate public state across the server-to-client component boundary.
  return <AdminAppClient {...props} {...(
    initialState?.status === "loading" || initialState?.status === "ready" || initialState?.status === "error"
      ? { initialState }
      : {}
  )} />;
}
