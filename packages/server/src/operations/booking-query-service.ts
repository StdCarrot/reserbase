import type {
  PublicBookingQueryRepository,
  PublicCursorQuery,
  TrustedOrganizationContext,
} from "@reserbase/core";

import {
  operationResult,
  organizationScope,
  tenantRecordNotFound,
} from "./operation-service-support.js";

export interface BookingQueryService {
  list(context: TrustedOrganizationContext, query: PublicCursorQuery): Promise<ReturnType<typeof operationResult>>;
  read(context: TrustedOrganizationContext, bookingId: string): Promise<ReturnType<typeof operationResult>>;
  readSeries(context: TrustedOrganizationContext, bookingSeriesId: string): Promise<ReturnType<typeof operationResult>>;
}

export function createBookingQueryService(config: Readonly<{
  repository: PublicBookingQueryRepository;
}>): BookingQueryService {
  return Object.freeze<BookingQueryService>({
    async list(context, query) {
      return operationResult(
        "VALUE",
        await config.repository.list(organizationScope(context), query, {
          own: context.permissions.some(({ permissionId }) => permissionId === "reserbase.booking.read"),
          managed: context.permissions.some(({ permissionId }) => permissionId === "reserbase.booking.manage"),
        }),
      );
    },
    async read(context, bookingId) {
      const value = await config.repository.findById(
        organizationScope(context),
        bookingId,
      );
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
    async readSeries(context, bookingSeriesId) {
      const value = await config.repository.findSeriesById(
        organizationScope(context),
        bookingSeriesId,
      );
      if (value === null) throw tenantRecordNotFound();
      return operationResult("VALUE", value);
    },
  });
}
