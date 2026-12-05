import { createDeliveryMaintenanceMigration } from "./delivery-maintenance.js";
import { createCalendarSyncStateMigration } from "./calendar-sync-state.js";
import { createOutboxOriginalDelayMigration } from "./outbox-original-delay.js";
import { createOfferingInvitationsMigration } from "./offering-invitations.js";
import {
  validateDatabaseNamespace,
  type DatabaseNamespace,
} from "../namespace.js";
import type { MigrationConstructor } from "./migration-constructor.js";
import { createParticipantCapacityMigration } from "./participant-capacity.js";
import { createMysqlCompatibilityProofMigration } from "./mysql/0000000000001-compatibility-proof.js";
import { createMysqlTenancyCatalogMigration } from "./mysql/0000000000003-tenancy-catalog.js";
import { createMysqlAuditIdempotencyMigration } from "./mysql/0000000000004-audit-idempotency.js";
import { createMysqlReservationInventoryMigration } from "./mysql/0000000000005-reservation-inventory.js";
import { createMysqlOccurrenceInventoryMigration } from "./mysql/0000000000006-occurrence-inventory.js";
import { createMysqlResourceRequirementsMigration } from "./mysql/0000000000007-resource-requirements.js";
import { createMysqlBookingSeriesMigration } from "./mysql/0000000000008-booking-series.js";
import { createMysqlWaitlistMigration } from "./mysql/0000000000009-waitlist.js";
import { createMysqlCatalogAuthorizationMigration } from "./mysql/0000000000010-catalog-authorization.js";
import { createMysqlSystemOperationRecordsMigration } from "./mysql/0000000000011-system-operation-records.js";
import { createMysqlRateLimitsMigration } from "./mysql/0000000000012-rate-limits.js";
import { createMysqlAuthCredentialsMigration } from "./mysql/0000000000013-auth-credentials.js";
import { createMysqlProtocolConfigurationMigration } from "./mysql/0000000000014-protocol-configuration.js";
import { createMysqlExchangeCredentialsMigration } from "./mysql/0000000000015-exchange-credentials.js";
import { createMysqlCalendarProjectionMigration } from "./mysql/0000000000016-calendar-projection.js";
import { createMysqlExternalIdentityIssuerMigration } from "./mysql/0000000000017-external-identity-issuer.js";
import { createMysqlOutboxMigration } from "./mysql/0000000000018-outbox.js";
import { createMysqlNotificationsMigration } from "./mysql/0000000000019-notifications.js";
import { createMysqlWebhooksMigration } from "./mysql/0000000000020-webhooks.js";
import { createMysqlPaymentsMigration } from "./mysql/0000000000021-payments.js";
import { createPostgresCompatibilityProofMigration } from "./postgres/0000000000001-compatibility-proof.js";
import { createPostgresTenancyCatalogMigration } from "./postgres/0000000000003-tenancy-catalog.js";
import { createPostgresAuditIdempotencyMigration } from "./postgres/0000000000004-audit-idempotency.js";
import { createPostgresReservationInventoryMigration } from "./postgres/0000000000005-reservation-inventory.js";
import { createPostgresOccurrenceInventoryMigration } from "./postgres/0000000000006-occurrence-inventory.js";
import { createPostgresResourceRequirementsMigration } from "./postgres/0000000000007-resource-requirements.js";
import { createPostgresBookingSeriesMigration } from "./postgres/0000000000008-booking-series.js";
import { createPostgresWaitlistMigration } from "./postgres/0000000000009-waitlist.js";
import { createPostgresCatalogAuthorizationMigration } from "./postgres/0000000000010-catalog-authorization.js";
import { createPostgresSystemOperationRecordsMigration } from "./postgres/0000000000011-system-operation-records.js";
import { createPostgresRateLimitsMigration } from "./postgres/0000000000012-rate-limits.js";
import { createPostgresAuthCredentialsMigration } from "./postgres/0000000000013-auth-credentials.js";
import { createPostgresProtocolConfigurationMigration } from "./postgres/0000000000014-protocol-configuration.js";
import { createPostgresExchangeCredentialsMigration } from "./postgres/0000000000015-exchange-credentials.js";
import { createPostgresCalendarProjectionMigration } from "./postgres/0000000000016-calendar-projection.js";
import { createPostgresExternalIdentityIssuerMigration } from "./postgres/0000000000017-external-identity-issuer.js";
import { createPostgresOutboxMigration } from "./postgres/0000000000018-outbox.js";
import { createPostgresNotificationsMigration } from "./postgres/0000000000019-notifications.js";
import { createPostgresWebhooksMigration } from "./postgres/0000000000020-webhooks.js";
import { createPostgresPaymentsMigration } from "./postgres/0000000000021-payments.js";
import { createSqliteCompatibilityProofMigration } from "./sqlite/0000000000001-compatibility-proof.js";
import { createSqliteProtocolRecordMigration } from "./sqlite/0000000000002-protocol-record.js";
import { createSqliteTenancyCatalogMigration } from "./sqlite/0000000000003-tenancy-catalog.js";
import { createSqliteAuditIdempotencyMigration } from "./sqlite/0000000000004-audit-idempotency.js";
import { createSqliteReservationInventoryMigration } from "./sqlite/0000000000005-reservation-inventory.js";
import { createSqliteOccurrenceInventoryMigration } from "./sqlite/0000000000006-occurrence-inventory.js";
import { createSqliteResourceRequirementsMigration } from "./sqlite/0000000000007-resource-requirements.js";
import { createSqliteBookingSeriesMigration } from "./sqlite/0000000000008-booking-series.js";
import { createSqliteWaitlistMigration } from "./sqlite/0000000000009-waitlist.js";
import { createSqliteCatalogAuthorizationMigration } from "./sqlite/0000000000010-catalog-authorization.js";
import { createSqliteSystemOperationRecordsMigration } from "./sqlite/0000000000011-system-operation-records.js";
import { createSqliteRateLimitsMigration } from "./sqlite/0000000000012-rate-limits.js";
import { createSqliteAuthCredentialsMigration } from "./sqlite/0000000000013-auth-credentials.js";
import { createSqliteProtocolConfigurationMigration } from "./sqlite/0000000000014-protocol-configuration.js";
import { createSqliteExchangeCredentialsMigration } from "./sqlite/0000000000015-exchange-credentials.js";
import { createSqliteCalendarProjectionMigration } from "./sqlite/0000000000016-calendar-projection.js";
import { createSqliteExternalIdentityIssuerMigration } from "./sqlite/0000000000017-external-identity-issuer.js";
import { createSqliteOutboxMigration } from "./sqlite/0000000000018-outbox.js";
import { createSqliteNotificationsMigration } from "./sqlite/0000000000019-notifications.js";
import { createSqliteWebhooksMigration } from "./sqlite/0000000000020-webhooks.js";
import { createSqlitePaymentsMigration } from "./sqlite/0000000000021-payments.js";

export function createReserbaseMigrations(
  namespace: DatabaseNamespace,
): MigrationConstructor[] {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const migrations = validatedNamespace.dialect === "postgres"
    ? [
        createPostgresCompatibilityProofMigration(validatedNamespace),
        createPostgresTenancyCatalogMigration(validatedNamespace),
        createPostgresAuditIdempotencyMigration(validatedNamespace),
        createPostgresReservationInventoryMigration(validatedNamespace),
        createPostgresOccurrenceInventoryMigration(validatedNamespace),
        createPostgresResourceRequirementsMigration(validatedNamespace),
        createPostgresBookingSeriesMigration(validatedNamespace),
        createPostgresWaitlistMigration(validatedNamespace),
        createPostgresCatalogAuthorizationMigration(validatedNamespace),
        createPostgresSystemOperationRecordsMigration(validatedNamespace),
        createPostgresRateLimitsMigration(validatedNamespace),
        createPostgresAuthCredentialsMigration(validatedNamespace),
        createPostgresProtocolConfigurationMigration(validatedNamespace),
        createPostgresExchangeCredentialsMigration(validatedNamespace),
        createPostgresCalendarProjectionMigration(validatedNamespace),
        createPostgresExternalIdentityIssuerMigration(validatedNamespace),
        createPostgresOutboxMigration(validatedNamespace),
        createPostgresNotificationsMigration(validatedNamespace),
        createPostgresWebhooksMigration(validatedNamespace),
        createPostgresPaymentsMigration(validatedNamespace),
      ]
    : validatedNamespace.dialect === "mysql"
      ? [
          createMysqlCompatibilityProofMigration(validatedNamespace),
          createMysqlTenancyCatalogMigration(validatedNamespace),
          createMysqlAuditIdempotencyMigration(validatedNamespace),
          createMysqlReservationInventoryMigration(validatedNamespace),
          createMysqlOccurrenceInventoryMigration(validatedNamespace),
          createMysqlResourceRequirementsMigration(validatedNamespace),
          createMysqlBookingSeriesMigration(validatedNamespace),
          createMysqlWaitlistMigration(validatedNamespace),
          createMysqlCatalogAuthorizationMigration(validatedNamespace),
          createMysqlSystemOperationRecordsMigration(validatedNamespace),
          createMysqlRateLimitsMigration(validatedNamespace),
          createMysqlAuthCredentialsMigration(validatedNamespace),
          createMysqlProtocolConfigurationMigration(validatedNamespace),
          createMysqlExchangeCredentialsMigration(validatedNamespace),
          createMysqlCalendarProjectionMigration(validatedNamespace),
          createMysqlExternalIdentityIssuerMigration(validatedNamespace),
          createMysqlOutboxMigration(validatedNamespace),
          createMysqlNotificationsMigration(validatedNamespace),
          createMysqlWebhooksMigration(validatedNamespace),
          createMysqlPaymentsMigration(validatedNamespace),
        ]
      : [
          createSqliteCompatibilityProofMigration(validatedNamespace),
          createSqliteProtocolRecordMigration(validatedNamespace),
          createSqliteTenancyCatalogMigration(validatedNamespace),
          createSqliteAuditIdempotencyMigration(validatedNamespace),
          createSqliteReservationInventoryMigration(validatedNamespace),
          createSqliteOccurrenceInventoryMigration(validatedNamespace),
          createSqliteResourceRequirementsMigration(validatedNamespace),
          createSqliteBookingSeriesMigration(validatedNamespace),
          createSqliteWaitlistMigration(validatedNamespace),
          createSqliteCatalogAuthorizationMigration(validatedNamespace),
          createSqliteSystemOperationRecordsMigration(validatedNamespace),
          createSqliteRateLimitsMigration(validatedNamespace),
          createSqliteAuthCredentialsMigration(validatedNamespace),
          createSqliteProtocolConfigurationMigration(validatedNamespace),
          createSqliteExchangeCredentialsMigration(validatedNamespace),
          createSqliteCalendarProjectionMigration(validatedNamespace),
          createSqliteExternalIdentityIssuerMigration(validatedNamespace),
          createSqliteOutboxMigration(validatedNamespace),
          createSqliteNotificationsMigration(validatedNamespace),
          createSqliteWebhooksMigration(validatedNamespace),
          createSqlitePaymentsMigration(validatedNamespace),
        ];

  migrations.push(
    createParticipantCapacityMigration(validatedNamespace),
    createOfferingInvitationsMigration(validatedNamespace),
    createOutboxOriginalDelayMigration(validatedNamespace),
    createCalendarSyncStateMigration(validatedNamespace),
    createDeliveryMaintenanceMigration(validatedNamespace),
  );
  Object.freeze(migrations);
  return migrations;
}
