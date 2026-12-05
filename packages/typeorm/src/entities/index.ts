import { createBookingDeliveryEffectEntity, createWebhookSecretRetirementEntity } from "./delivery-maintenance.js";
import { createOfferingInvitationEntity } from "./offering-invitation.js";
import type { EntitySchema } from "typeorm";

import { createApiCredentialEntity } from "./api-credential.js";
import { createApplicationPasswordEntity } from "./application-password.js";
import { createAuditEntryEntity } from "./audit-entry.js";
import { createAuthSessionEntity } from "./auth-session.js";
import { createExternalIdentityEntity } from "./external-identity.js";
import { createExternalIdentityTransactionEntity } from "./external-identity-transaction.js";
import { createBookingAllocationEntity } from "./booking-allocation.js";
import { createBookingOccurrenceOverrideEntity } from "./booking-occurrence-override.js";
import { createBookingSeriesEntity } from "./booking-series.js";
import { createBookingEntity } from "./booking.js";
import { createCalendarObjectEntity } from "./calendar-object.js";
import { createCalendarSyncStateEntity } from "./calendar-sync-state.js";
import { createCalendarSyncChangeEntity } from "./calendar-sync-change.js";
import { createCompatibilityProofEntity } from "./compatibility-proof.js";
import { createIdempotencyRecordEntity } from "./idempotency-record.js";
import { createInventoryGuardEntity } from "./inventory-guard.js";
import { createMembershipScopeAssignmentEntity } from "./membership-scope-assignment.js";
import { createMembershipEntity } from "./membership.js";
import { createNotificationDeliveryEntity } from "./notification-delivery.js";
import { createNotificationTemplateEntity } from "./notification-template.js";
import { createOccurrenceEntity } from "./occurrence.js";
import { createOccurrenceTemplateEntity } from "./occurrence-template.js";
import { createOccurrenceTemplateMaterializationEntity } from "./occurrence-template-materialization.js";
import { createOAuthClientEntity } from "./oauth-client.js";
import { createOAuthSigningKeyEntity } from "./oauth-signing-key.js";
import { createOutboxAttemptEntity } from "./outbox-attempt.js";
import { createOutboxRecordEntity } from "./outbox-record.js";
import { createOfferingAssignmentPolicyEntity } from "./offering-assignment-policy.js";
import { createOrganizationEntity } from "./organization.js";
import { createPolicyAssignmentEntity } from "./policy-assignment.js";
import { createPrincipalSystemRoleEntity } from "./principal-system-role.js";
import { createPrincipalEntity } from "./principal.js";
import { createPrincipalCredentialEntity } from "./principal-credential.js";
import { createProtocolProtectionGuardEntity } from "./protocol-protection-guard.js";
import { createProtocolRecordEntity } from "./protocol-record.js";
import { createRateLimitBucketEntity } from "./rate-limit-bucket.js";
import { createRecoveryCodeEntity } from "./recovery-code.js";
import { createResourcePoolMembershipEntity } from "./resource-pool-membership.js";
import { createResourcePoolEntity } from "./resource-pool.js";
import { createResourceRequirementEntity } from "./resource-requirement.js";
import { createResourceRequirementEligibilityEntity } from "./resource-requirement-eligibility.js";
import { createResourceScopeAssignmentEntity } from "./resource-scope-assignment.js";
import { createResourceEntity } from "./resource.js";
import { createScopeAncestryEntity } from "./scope-ancestry.js";
import { createScopeNodeEntity } from "./scope-node.js";
import { createScheduleExceptionEntity } from "./schedule-exception.js";
import { createScheduleRuleEntity } from "./schedule-rule.js";
import { createServiceOfferingEntity } from "./service-offering.js";
import { createServiceEntity } from "./service.js";
import { createSystemAuditEntryEntity } from "./system-audit-entry.js";
import { createSystemIdempotencyRecordEntity } from "./system-idempotency-record.js";
import { createWaitlistEntryEntity } from "./waitlist-entry.js";
import { createWebhookDeliveryEntity } from "./webhook-delivery.js";
import { createWebhookSubscriptionEntity } from "./webhook-subscription.js";
import { createPaymentIntentEntity } from "./payment-intent.js";
import { createRefundIntentEntity } from "./refund-intent.js";
import type { DatabaseNamespace } from "../namespace.js";

export type { ResourceRecord } from "./resource.js";
export type { ServiceOfferingRecord } from "./service-offering.js";
export { occurrenceTemplateBaseTableName, occurrenceTemplateEntityName, type OccurrenceTemplateRecord } from "./occurrence-template.js";
export { occurrenceTemplateMaterializationBaseTableName, occurrenceTemplateMaterializationEntityName, type OccurrenceTemplateMaterializationRecord } from "./occurrence-template-materialization.js";
export { notificationTemplateBaseTableName, notificationTemplateEntityName, type NotificationTemplateRow } from "./notification-template.js";
export { notificationDeliveryBaseTableName, notificationDeliveryEntityName, type NotificationDeliveryRow } from "./notification-delivery.js";
export { webhookSubscriptionBaseTableName, webhookSubscriptionEntityName, type WebhookSubscriptionRow } from "./webhook-subscription.js";
export { webhookDeliveryBaseTableName, webhookDeliveryEntityName, type WebhookDeliveryRow } from "./webhook-delivery.js";
export { paymentIntentBaseTableName, paymentIntentEntityName, type PaymentIntentRow } from "./payment-intent.js";
export { refundIntentBaseTableName, refundIntentEntityName, type RefundIntentRow } from "./refund-intent.js";
export {
  outboxRecordBaseTableName,
  outboxRecordEntityName,
  MAX_OUTBOX_PAYLOAD_BYTES,
  type OutboxRecordRow,
} from "./outbox-record.js";
export {
  outboxAttemptBaseTableName,
  outboxAttemptEntityName,
  type OutboxAttemptRow,
} from "./outbox-attempt.js";
export {
  calendarObjectBaseTableName,
  calendarObjectEntityName,
  type CalendarObjectRecord,
} from "./calendar-object.js";
export {
  calendarSyncChangeBaseTableName,
  calendarSyncChangeEntityName,
  type CalendarSyncChangeRecord,
} from "./calendar-sync-change.js";
export {
  apiCredentialBaseTableName,
  apiCredentialEntityName,
  type ApiCredentialRecord,
  type ApiCredentialSubjectKind,
} from "./api-credential.js";
export {
  applicationPasswordBaseTableName,
  applicationPasswordEntityName,
  type ApplicationPasswordRecord,
} from "./application-password.js";
export {
  authSessionBaseTableName,
  authSessionEntityName,
  type AuthSessionRecord,
  type AuthSessionSource,
} from "./auth-session.js";
export {
  principalCredentialBaseTableName,
  principalCredentialEntityName,
  type PrincipalCredentialKind,
  type PrincipalCredentialRecord,
  type PrincipalCredentialStatus,
} from "./principal-credential.js";
export {
  recoveryCodeBaseTableName,
  recoveryCodeEntityName,
  type RecoveryCodeRecord,
} from "./recovery-code.js";
export {
  systemAuditEntryBaseTableName,
  systemAuditEntryEntityName,
  type SystemAuditEntryRecord,
} from "./system-audit-entry.js";
export {
  MAX_SYSTEM_OPERATION_OUTCOME_LENGTH,
  systemIdempotencyRecordBaseTableName,
  systemIdempotencyRecordEntityName,
  type SystemIdempotencyRecordRow,
} from "./system-idempotency-record.js";
export {
  rateLimitBucketBaseTableName,
  rateLimitBucketEntityName,
  type RateLimitBucketRow,
} from "./rate-limit-bucket.js";

export function createReserbaseEntities(
  namespace: DatabaseNamespace,
): EntitySchema[] {
  const entities = [
    createCompatibilityProofEntity(namespace),
    createProtocolProtectionGuardEntity(namespace),
    createProtocolRecordEntity(namespace),
    createOrganizationEntity(namespace),
    createPrincipalEntity(namespace),
    createPrincipalSystemRoleEntity(namespace),
    createScopeNodeEntity(namespace),
    createScopeAncestryEntity(namespace),
    createMembershipEntity(namespace),
    createMembershipScopeAssignmentEntity(namespace),
    createResourceEntity(namespace),
    createResourceScopeAssignmentEntity(namespace),
    createResourcePoolEntity(namespace),
    createResourcePoolMembershipEntity(namespace),
    createServiceEntity(namespace),
    createServiceOfferingEntity(namespace),
    createOfferingInvitationEntity(namespace),
    createPolicyAssignmentEntity(namespace),
    createAuditEntryEntity(namespace),
    createIdempotencyRecordEntity(namespace),
    createScheduleRuleEntity(namespace),
    createScheduleExceptionEntity(namespace),
    createBookingSeriesEntity(namespace),
    createBookingEntity(namespace),
    createBookingOccurrenceOverrideEntity(namespace),
    createBookingAllocationEntity(namespace),
    createInventoryGuardEntity(namespace),
    createOccurrenceEntity(namespace),
    createOccurrenceTemplateEntity(namespace),
    createOccurrenceTemplateMaterializationEntity(namespace),
    createResourceRequirementEntity(namespace),
    createResourceRequirementEligibilityEntity(namespace),
    createOfferingAssignmentPolicyEntity(namespace),
    createWaitlistEntryEntity(namespace),
    createSystemAuditEntryEntity(namespace),
    createSystemIdempotencyRecordEntity(namespace),
    createRateLimitBucketEntity(namespace),
    createPrincipalCredentialEntity(namespace),
    createAuthSessionEntity(namespace),
    createRecoveryCodeEntity(namespace),
    createOAuthClientEntity(namespace),
    createOAuthSigningKeyEntity(namespace),
    createExternalIdentityEntity(namespace),
    createExternalIdentityTransactionEntity(namespace),
    createApiCredentialEntity(namespace),
    createApplicationPasswordEntity(namespace),
    createCalendarObjectEntity(namespace),
    createCalendarSyncChangeEntity(namespace),
    createCalendarSyncStateEntity(namespace),
    createOutboxRecordEntity(namespace),
    createOutboxAttemptEntity(namespace),
    createNotificationTemplateEntity(namespace),
    createNotificationDeliveryEntity(namespace),
    createWebhookSubscriptionEntity(namespace),
    createWebhookDeliveryEntity(namespace),
    createBookingDeliveryEffectEntity(namespace),
    createWebhookSecretRetirementEntity(namespace),
    createPaymentIntentEntity(namespace),
    createRefundIntentEntity(namespace),
  ];

  Object.freeze(entities);
  return entities;
}
