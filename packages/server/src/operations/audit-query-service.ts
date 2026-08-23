import {
  requireCreatedOperationScope,
  type OperationScope,
  type PublicAuditQueryRepository,
  type PublicCursorQuery,
} from "@reserbase/core";

import {
  operationResult,
  tenantRecordNotFound,
} from "./operation-service-support.js";

export interface AuditQueryService {
  list(scope: OperationScope, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(scope: OperationScope, auditEntryId: string): Promise<ReturnType<typeof operationResult>>;
}

export function createAuditQueryService(config: Readonly<{
  repository: PublicAuditQueryRepository;
}>): AuditQueryService {
  return Object.freeze<AuditQueryService>({
    async list(suppliedScope, query) {
      const scope = requireCreatedOperationScope(suppliedScope);
      return operationResult("VALUE", await config.repository.list(scope, query));
    },
    async read(suppliedScope, auditEntryId) {
      const scope = requireCreatedOperationScope(suppliedScope);
      const value = await config.repository.findById(scope, auditEntryId);
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
  });
}
