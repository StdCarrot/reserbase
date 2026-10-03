export type OAuthInteractionDescription =
  | Readonly<{
      interactionId: string;
      kind: "SIGN_IN";
    }>
  | Readonly<{
      interactionId: string;
      kind: "OAUTH_CONSENT";
      oauth: Readonly<{
        clientId: string;
        clientName: string;
        interactionId: string;
        scopes: readonly string[];
      }>;
    }>;

export interface OAuthInteractionController {
  describe(input: Readonly<{
    interactionId: string;
    request: Request;
  }>): Promise<OAuthInteractionDescription>;
  finish(input: Readonly<{
    approved: boolean;
    interactionId: string;
    principalId: string;
    request: Request;
  }>): Promise<Response>;
}
