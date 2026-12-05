import type { PublicCursorQuery } from "@reserbase/core";
import type { DataSource, EntityManager } from "typeorm";

import { createOAuthClientRegistry } from "./client-registry.js";
import { createOAuthSigningKeyService } from "./signing-keys.js";

export interface OAuthClientManagementStore {
  list(query: PublicCursorQuery): Promise<Readonly<{
    items: readonly unknown[];
    nextCursor: string | null;
  }>>;
  register(input: Readonly<{
    clientId: string;
    clientType: "PUBLIC" | "CONFIDENTIAL";
    redirectUris: readonly string[];
    grantTypes: readonly (
      | "authorization_code"
      | "refresh_token"
      | "client_credentials"
    )[];
    scopes: readonly string[];
  }>): Promise<Readonly<{
    clientId: string;
    clientSecret?: string;
  }>>;
  revoke(clientId: string): Promise<boolean>;
}

export interface OAuthSigningKeyManagementStore {
  list(query: PublicCursorQuery): Promise<Readonly<{
    items: readonly unknown[];
    nextCursor: string | null;
  }>>;
  rotate(input: Readonly<{ overlapSeconds: number }>): Promise<Readonly<{
    keyId: string;
  }>>;
  revoke(keyId: string): Promise<boolean>;
}

export interface OAuthManagementStore {
  readonly oauthClients: OAuthClientManagementStore;
  readonly signingKeys: OAuthSigningKeyManagementStore;
}

export function createOAuthManagementStore(options: Readonly<{
  credentialProtectionKey: Uint8Array;
  dataSource: DataSource;
  administrativeManager?: EntityManager;
}>): OAuthManagementStore {
  const clients = createOAuthClientRegistry(options);
  const signingKeys = createOAuthSigningKeyService(options);
  return Object.freeze({
    oauthClients: Object.freeze({
      list: clients.list,
      register: clients.register,
      revoke: clients.revoke,
    }),
    signingKeys: Object.freeze({
      list: signingKeys.list,
      rotate: signingKeys.rotate,
      revoke: signingKeys.revoke,
    }),
  });
}
