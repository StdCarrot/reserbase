import { isIP } from "node:net";

import {
  createWebhookFailureMetadata,
  WebhookDeliveryFailureError,
} from "@reserbase/core";

export type WebhookAddressCategory =
  | "PUBLIC"
  | "PRIVATE"
  | "LINK_LOCAL"
  | "LOOPBACK"
  | "UNSPECIFIED"
  | "RESERVED";

export interface WebhookResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface WebhookResolvedTarget extends WebhookResolvedAddress {
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
}

export interface WebhookNetworkPolicy {
  resolve(
    url: string,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<WebhookResolvedTarget>;
}

export interface WebhookNetworkPolicyConfig {
  resolve(
    hostname: string,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<readonly WebhookResolvedAddress[]>;
  readonly authorizeRestrictedAddress?: (
    input: Readonly<{
      hostname: string;
      address: string;
      family: 4 | 6;
      category: Exclude<WebhookAddressCategory, "PUBLIC">;
    }>,
    options?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<boolean>;
}

function failure(code: "WEBHOOK_TARGET_INVALID" | "WEBHOOK_TARGET_RESTRICTED" | "WEBHOOK_DNS_FAILED" | "WEBHOOK_ABORTED") {
  return new WebhookDeliveryFailureError(createWebhookFailureMetadata(code));
}

async function abortable<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (signal?.aborted === true) throw failure("WEBHOOK_ABORTED");
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(failure("WEBHOOK_ABORTED"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}

function ipv4Category(address: string): WebhookAddressCategory {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value))) {
    return "RESERVED";
  }
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return "UNSPECIFIED";
  if (a === 127) return "LOOPBACK";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return "PRIVATE";
  }
  if (a === 169 && b === 254) return "LINK_LOCAL";
  if (
    (a === 100 && b >= 64 && b <= 127)
    || a >= 224
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 0 && c === 2)
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
  ) return "RESERVED";
  return "PUBLIC";
}

function expandedIpv6(address: string): readonly number[] | null {
  let normalized = address.toLowerCase();
  const zoneIndex = normalized.indexOf("%");
  if (zoneIndex >= 0) normalized = normalized.slice(0, zoneIndex);
  const mappedIndex = normalized.lastIndexOf(":");
  if (normalized.includes(".") && mappedIndex >= 0) {
    const mapped = normalized.slice(mappedIndex + 1);
    if (isIP(mapped) !== 4) return null;
    const octets = mapped.split(".").map(Number);
    normalized = `${normalized.slice(0, mappedIndex)}:${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] === "" ? [] : halves[0]!.split(":");
  const right = halves.length === 1 || halves[1] === "" ? [] : halves[1]!.split(":");
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const parts = [...left, ...Array(missing).fill("0"), ...right];
  if (parts.length !== 8 || parts.some((part) => !/^[a-f0-9]{1,4}$/u.test(part))) {
    return null;
  }
  return parts.map((part) => Number.parseInt(part, 16));
}

function addressCategory(address: string, family: 4 | 6): WebhookAddressCategory {
  if (isIP(address) !== family) return "RESERVED";
  if (family === 4) return ipv4Category(address);
  const groups = expandedIpv6(address);
  if (groups === null) return "RESERVED";
  if (groups.every((value) => value === 0)) return "UNSPECIFIED";
  if (groups.slice(0, 7).every((value) => value === 0) && groups[7] === 1) {
    return "LOOPBACK";
  }
  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return "PRIVATE";
  if ((first & 0xffc0) === 0xfe80) return "LINK_LOCAL";
  if ((first & 0xff00) === 0xff00) return "RESERVED";
  if (
    groups.slice(0, 5).every((value) => value === 0)
    && groups[5] === 0xffff
  ) {
    return ipv4Category(`${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`);
  }
  if (
    first < 0x2000
    || first > 0x3fff
    || (first === 0x2001 && groups[1]! <= 0x01ff)
    || (first === 0x2001 && groups[1] === 0x0db8)
    || first === 0x2002
    || (first === 0x3fff && groups[1]! < 0x1000)
  ) return "RESERVED";
  return "PUBLIC";
}

function target(value: unknown) {
  if (typeof value !== "string" || value.length > 2_048) {
    throw failure("WEBHOOK_TARGET_INVALID");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw failure("WEBHOOK_TARGET_INVALID");
  }
  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.hostname.length === 0
    || parsed.hash !== ""
  ) {
    throw failure("WEBHOOK_TARGET_INVALID");
  }
  return parsed;
}

export function createWebhookNetworkPolicy(
  config: WebhookNetworkPolicyConfig,
): WebhookNetworkPolicy {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.resolve !== "function"
    || (
      config.authorizeRestrictedAddress !== undefined
      && typeof config.authorizeRestrictedAddress !== "function"
    )
  ) {
    throw new TypeError("Webhook network policy configuration is invalid.");
  }
  return Object.freeze({
    async resolve(url: string, options?: Readonly<{ signal?: AbortSignal }>) {
      const parsed = target(url);
      const hostname = parsed.hostname.startsWith("[")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;
      if (options?.signal?.aborted === true) throw failure("WEBHOOK_ABORTED");
      let supplied: readonly WebhookResolvedAddress[];
      if (isIP(hostname) !== 0) {
        supplied = [{
          address: hostname,
          family: isIP(hostname) as 4 | 6,
        }];
      } else {
        try {
          supplied = await abortable(
            config.resolve(hostname, options),
            options?.signal,
          );
        } catch (error) {
          if (error instanceof WebhookDeliveryFailureError) throw error;
          throw failure("WEBHOOK_DNS_FAILED");
        }
      }
      if (!Array.isArray(supplied) || supplied.length < 1 || supplied.length > 16) {
        throw failure("WEBHOOK_DNS_FAILED");
      }
      const accepted: WebhookResolvedAddress[] = [];
      for (const entry of supplied) {
        if (
          typeof entry !== "object"
          || entry === null
          || (entry.family !== 4 && entry.family !== 6)
          || typeof entry.address !== "string"
          || isIP(entry.address) !== entry.family
        ) {
          throw failure("WEBHOOK_DNS_FAILED");
        }
        const category = addressCategory(entry.address, entry.family);
        if (category !== "PUBLIC") {
          const authorized = config.authorizeRestrictedAddress === undefined
            ? false
            : await abortable(config.authorizeRestrictedAddress({
              hostname,
              address: entry.address,
              family: entry.family,
              category,
            }, options), options?.signal);
          if (authorized !== true) throw failure("WEBHOOK_TARGET_RESTRICTED");
        }
        accepted.push(Object.freeze({
          address: entry.address,
          family: entry.family,
        }));
      }
      const selected = accepted[0]!;
      return Object.freeze({
        url: parsed.href,
        hostname,
        port: parsed.port === "" ? 443 : Number(parsed.port),
        address: selected.address,
        family: selected.family,
      });
    },
  });
}
