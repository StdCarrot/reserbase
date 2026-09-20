import type { AuthInteractionViewData } from "./view-data.js";

export interface AuthInteractionRenderer {
  render(view: AuthInteractionViewData): Response | Promise<Response>;
}

export function requireAuthInteractionRenderer(
  value: AuthInteractionRenderer,
) {
  if (
    typeof value !== "object"
    || value === null
    || typeof value.render !== "function"
  ) {
    throw new TypeError("Authentication interaction renderer is invalid.");
  }
  return value;
}
