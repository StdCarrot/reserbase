import type { AnonymousPrincipal, Principal } from "../principal.js";
import type { AuthenticationMethod, ResolvedPermission } from "../request-context.js";

export type AuthManagementCapability =
  | "manage-users"
  | "manage-sessions"
  | "manage-credentials"
  | "manage-clients"
  | "manage-signing-keys";

export interface AuthResolution {
  readonly principal: Principal | AnonymousPrincipal;
  readonly organizationId?: string;
  readonly sessionId?: string;
  readonly authenticationMethod?: AuthenticationMethod;
  readonly permissions: readonly ResolvedPermission[];
}

export interface RevokeSessionInput {
  readonly sessionId: string;
}

export interface AuthAdapter {
  readonly managementCapabilities: readonly AuthManagementCapability[];
  resolve(request: Request): Promise<AuthResolution>;
  revokeSession(input: RevokeSessionInput): Promise<void>;
}
