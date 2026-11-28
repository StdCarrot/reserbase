import type Provider from "oidc-provider";

import type { OAuthGrantLifecycle } from "./grant-binding.js";
import { executeOAuthInteractionCommand } from "./fetch-handler.js";
import type {
  OAuthInteractionController,
  OAuthInteractionDescription,
} from "./interaction-contract.js";

const interactionIdentifier = /^[A-Za-z0-9_-]{1,64}$/u;

function requireInteractionId(value: string) {
  if (
    typeof value !== "string"
    || !interactionIdentifier.test(value)
  ) {
    throw new TypeError("OAuth interaction identifier is invalid.");
  }
  return value;
}

function providerRequest(
  issuerValue: string,
  interactionId: string,
  source: Request,
) {
  const issuer = new URL(issuerValue);
  const issuerPath = issuer.pathname === "/"
    ? ""
    : issuer.pathname.replace(/\/$/u, "");
  const url = new URL(
    `${issuerPath}/interaction/${encodeURIComponent(interactionId)}`,
    issuer.origin,
  );
  const headers = new Headers();
  const cookie = source.headers.get("cookie");
  if (cookie !== null) headers.set("cookie", cookie);
  const userAgent = source.headers.get("user-agent");
  if (userAgent !== null) headers.set("user-agent", userAgent);
  return new Request(url, { headers });
}

function stringList(value: unknown, label: string) {
  if (
    value === undefined
    || !Array.isArray(value)
    || value.length > 32
    || value.some((entry) => (
      typeof entry !== "string"
      || entry.length === 0
      || entry.length > 128
    ))
  ) {
    if (value === undefined) return Object.freeze([] as string[]);
    throw new TypeError(`OAuth ${label} is invalid.`);
  }
  return Object.freeze([...new Set(value)]);
}

function consentScopes(details: Awaited<
  ReturnType<Provider["interactionDetails"]>
>) {
  const prompt = details.prompt.details as Readonly<{
    missingOIDCClaims?: unknown;
    missingOIDCScope?: unknown;
    missingResourceScopes?: unknown;
  }>;
  const scopes = [
    ...stringList(prompt.missingOIDCScope, "OIDC scopes"),
  ];
  if (
    prompt.missingResourceScopes !== undefined
    && (
      typeof prompt.missingResourceScopes !== "object"
      || prompt.missingResourceScopes === null
      || Array.isArray(prompt.missingResourceScopes)
    )
  ) {
    throw new TypeError("OAuth resource scopes are invalid.");
  }
  for (const value of Object.values(
    prompt.missingResourceScopes ?? {},
  )) {
    scopes.push(...stringList(value, "resource scopes"));
  }
  return Object.freeze([...new Set(scopes)].sort());
}

export function createOAuthInteractionController(
  provider: Provider,
  issuerValue: string,
  lifecycle?: OAuthGrantLifecycle,
): OAuthInteractionController {
  const issuer = new URL(issuerValue).href.replace(/\/$/u, "");

  async function details(interactionId: string, source: Request) {
    const request = providerRequest(
      issuer,
      requireInteractionId(interactionId),
      source,
    );
    return executeOAuthInteractionCommand(
      request,
      issuer,
      (incoming, outgoing) => provider.interactionDetails(incoming, outgoing),
    );
  }

  return Object.freeze({
    async describe(input: Readonly<{
      interactionId: string;
      request: Request;
    }>): Promise<OAuthInteractionDescription> {
      const interactionId = requireInteractionId(input.interactionId);
      const interaction = (await details(interactionId, input.request)).result;
      if (interaction.prompt.name === "login") {
        return Object.freeze({
          interactionId,
          kind: "SIGN_IN",
        });
      }
      if (interaction.prompt.name !== "consent") {
        throw new TypeError("OAuth interaction prompt is unsupported.");
      }
      const clientId = String(interaction.params.client_id ?? "");
      const client = await provider.Client.find(clientId);
      if (client === undefined) {
        throw new TypeError("OAuth interaction client is unavailable.");
      }
      const clientName = client.clientName ?? clientId;
      return Object.freeze({
        interactionId,
        kind: "OAUTH_CONSENT",
        oauth: Object.freeze({
          clientId,
          clientName,
          interactionId,
          scopes: consentScopes(interaction),
        }),
      });
    },

    async finish(input: Readonly<{
      approved: boolean;
      interactionId: string;
      principalId: string;
      request: Request;
    }>) {
      const interactionId = requireInteractionId(input.interactionId);
      const request = providerRequest(issuer, interactionId, input.request);
      const completed = await executeOAuthInteractionCommand(
        request,
        issuer,
        async (incoming, outgoing) => {
          const interaction = await provider.interactionDetails(
            incoming,
            outgoing,
          );
          if (interaction.prompt.name === "login") {
            if (!input.approved) {
              throw new TypeError("OAuth login cannot be denied here.");
            }
            await provider.interactionFinished(
              incoming,
              outgoing,
              { login: { accountId: input.principalId } },
              { mergeWithLastSubmission: false },
            );
            return;
          }
          if (interaction.prompt.name !== "consent") {
            throw new TypeError("OAuth interaction prompt is unsupported.");
          }
          if (interaction.session?.accountId !== input.principalId) {
            throw new TypeError("OAuth interaction principal does not match.");
          }
          const identity = await lifecycle?.resolveInteractiveIdentity(
            input.request.headers.get("cookie") ?? "",
          );
          if (lifecycle !== undefined && identity?.principalId !== input.principalId) {
            throw new TypeError("A verified interactive session is required.");
          }
          if (!input.approved) {
            await provider.interactionFinished(
              incoming,
              outgoing,
              {
                error: "access_denied",
                error_description: "The resource owner denied the request.",
              },
              { mergeWithLastSubmission: false },
            );
            return;
          }
          const clientId = String(interaction.params.client_id ?? "");
          const grant = interaction.grantId === undefined
            ? new provider.Grant({
                accountId: input.principalId,
                clientId,
              })
            : await provider.Grant.find(interaction.grantId);
          if (grant?.accountId !== input.principalId || grant.clientId !== clientId) {
            throw new TypeError("OAuth interaction grant is unavailable.");
          }
          const resourceOrganizationId = interaction.prompt.details.reserbaseOrganizationId;
          let bindOrganizationId: string | undefined;
          if (lifecycle !== undefined && interaction.params.resource !== undefined) {
            const organizationId = identity?.organizationId;
            if (organizationId === undefined
              || !await lifecycle.hasActiveMembership(input.principalId, organizationId)) {
              throw new TypeError("OAuth organization membership is unavailable.");
            }
            if (resourceOrganizationId !== organizationId) {
              throw new TypeError("OAuth interaction organization has changed.");
            }
            if (interaction.grantId === undefined) {
              bindOrganizationId = organizationId;
            } else {
              const binding = await lifecycle.bindings.find(
                interaction.grantId, input.principalId, clientId,
              );
              if (binding?.organizationId !== organizationId) {
                throw new TypeError("OAuth interaction organization has changed.");
              }
            }
          }
          const prompt = interaction.prompt.details as Readonly<{
            missingOIDCClaims?: unknown;
            missingOIDCScope?: unknown;
            missingResourceScopes?: unknown;
          }>;
          const oidcScopes = stringList(
            prompt.missingOIDCScope,
            "OIDC scopes",
          );
          if (oidcScopes.length > 0) grant.addOIDCScope(oidcScopes.join(" "));
          const oidcClaims = stringList(
            prompt.missingOIDCClaims,
            "OIDC claims",
          );
          if (oidcClaims.length > 0) grant.addOIDCClaims([...oidcClaims]);
          if (
            prompt.missingResourceScopes !== undefined
            && (
              typeof prompt.missingResourceScopes !== "object"
              || prompt.missingResourceScopes === null
              || Array.isArray(prompt.missingResourceScopes)
            )
          ) {
            throw new TypeError("OAuth resource scopes are invalid.");
          }
          for (const [resource, scopes] of Object.entries(
            prompt.missingResourceScopes ?? {},
          )) {
            const values = stringList(scopes, "resource scopes");
            if (values.length > 0) {
              grant.addResourceScope(resource, values.join(" "));
            }
          }
          const grantId = await grant.save();
          if (lifecycle !== undefined && bindOrganizationId !== undefined) {
            await lifecycle.bindings.save(grantId, clientId, {
              organizationId: bindOrganizationId,
              principalId: input.principalId,
            });
          }
          await provider.interactionFinished(
            incoming,
            outgoing,
            { consent: { grantId } },
            { mergeWithLastSubmission: true },
          );
        },
      );
      return completed.response;
    },
  });
}
