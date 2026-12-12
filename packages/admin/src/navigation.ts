import { canonicalMountPath } from "@reserbase/sdk";

import { CORE_ADMIN_PAGES } from "./pages/core-pages.js";

export const ADMIN_CAPABILITY_PERMISSIONS = Object.freeze({
  organizationRead: "reserbase.organization.read",
  organizationManage: "reserbase.organization.manage",
  scopeRead: "reserbase.scope.read",
  scopeManage: "reserbase.scope.manage",
  membershipRead: "reserbase.membership.read",
  membershipManage: "reserbase.membership.manage",
  catalogRead: "reserbase.catalog.read",
  catalogManage: "reserbase.catalog.manage",
  policyRead: "reserbase.policy.read",
  policyManage: "reserbase.policy.manage",
  scheduleRead: "reserbase.schedule.read",
  scheduleManage: "reserbase.schedule.manage",
  occurrenceRead: "reserbase.occurrence.read",
  occurrenceManage: "reserbase.occurrence.manage",
  bookingRead: "reserbase.booking.read",
  bookingManage: "reserbase.booking.manage",
  bookingApprove: "reserbase.booking.approve",
  bookingAssign: "reserbase.booking.assign",
  auditRead: "reserbase.audit.read",
  userRead: "reserbase.user.read",
  userManage: "reserbase.user.manage",
  sessionRead: "reserbase.auth-session.read",
  sessionManage: "reserbase.auth-session.manage",
  multiFactorRead: "reserbase.multi-factor.read",
  multiFactorManage: "reserbase.multi-factor.manage",
  oauthClientRead: "reserbase.oauth-client.read",
  oauthClientManage: "reserbase.oauth-client.manage",
  signingKeyRead: "reserbase.signing-key.read",
  signingKeyManage: "reserbase.signing-key.manage",
  apiCredentialRead: "reserbase.api-credential.read",
  apiCredentialManage: "reserbase.api-credential.manage",
  waitlistRead: "reserbase.waitlist.read",
  waitlistJoin: "reserbase.waitlist.join",
  waitlistManage: "reserbase.waitlist.manage",
  webhookRead: "reserbase.webhook.read",
  webhookManage: "reserbase.webhook.manage",
  paymentCreate: "reserbase.payment.create",
  paymentManage: "reserbase.payment.manage",
  refundManage: "reserbase.refund.manage",
  notificationRead: "reserbase.notification.read",
  notificationManage: "reserbase.notification.manage",
  providerRead: "reserbase.provider.read",
  deadLetterRead: "reserbase.dead-letter.read",
  deadLetterManage: "reserbase.dead-letter.manage",
} as const);

export type AdminCapability = keyof typeof ADMIN_CAPABILITY_PERMISSIONS;
export type AdminCapabilities = Readonly<Record<string, boolean | undefined>>;

export interface AdminNavigationDefinition {
  readonly id: string;
  readonly label: string;
  readonly segment: string;
  readonly capability: string;
  readonly alternativeCapability?: string;
  readonly path?: string;
}

export interface AdminNavigationItem extends AdminNavigationDefinition {
  readonly href: string;
}

export function hasAdminPageCapability(
  { capability, alternativeCapability }: AdminNavigationDefinition,
  capabilities: AdminCapabilities,
): boolean {
  return capabilities[capability] === true
    || (alternativeCapability !== undefined && capabilities[alternativeCapability] === true);
}

export function createAdminNavigation(input: Readonly<{
  mountPath: string;
  capabilities: AdminCapabilities;
  definitions?: readonly AdminNavigationDefinition[];
}>): readonly AdminNavigationItem[] {
  const mountPath = canonicalMountPath(input.mountPath);
  const definitions = input.definitions ?? CORE_ADMIN_PAGES;
  return Object.freeze(definitions
    .filter((definition) => hasAdminPageCapability(definition, input.capabilities))
    .map((definition) => Object.freeze({
      ...definition,
      href: definition.path === undefined
        ? `${mountPath}/${definition.segment}`
        : `${mountPath}${definition.path}`,
    })));
}
