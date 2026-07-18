export interface Principal {
  readonly kind: "principal";
  readonly principalId: string;
}

export interface AnonymousPrincipal {
  readonly kind: "anonymous";
}
