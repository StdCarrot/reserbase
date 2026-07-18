import type { AnonymousPrincipal, Principal } from "./principal.js";

export interface ResolvedPermission {
  readonly permissionId: string;
}

export interface ReserbaseRequestContext {
  readonly principal: Principal | AnonymousPrincipal;
  readonly organizationId?: string;
  readonly sessionId?: string;
  readonly locale: string;
  readonly timeZone: string;
  readonly permissions: readonly ResolvedPermission[];
  readonly requestId: string;
}
