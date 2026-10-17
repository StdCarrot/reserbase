import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";

import {
  createWebhookFailureMetadata,
  WebhookDeliveryFailureError,
} from "@reserbase/core";

import type {
  WebhookHttpRequest,
  WebhookHttpResponse,
  WebhookHttpTransport,
} from "./webhook-handler.js";

type HttpsRequest = typeof httpsRequest;

function error(code: "WEBHOOK_ABORTED" | "WEBHOOK_TIMEOUT" | "WEBHOOK_CONNECTION_FAILED") {
  return new WebhookDeliveryFailureError(createWebhookFailureMetadata(code));
}

function integer(value: unknown, label: string, maximum: number) {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function contentType(value: string | string[] | undefined) {
  const selected = Array.isArray(value) ? value[0] : value;
  if (
    typeof selected !== "string"
    || selected.trim().length === 0
    || selected.length > 255
    || /[\r\n]/u.test(selected)
  ) return null;
  return selected;
}

function validateRequest(request: WebhookHttpRequest) {
  if (
    typeof request !== "object"
    || request === null
    || request.method !== "POST"
    || request.followRedirects !== false
    || !(request.body instanceof Uint8Array)
    || request.body.byteLength > 16_384
    || (request.family !== 4 && request.family !== 6)
    || isIP(request.address) !== request.family
    || !Number.isInteger(request.port)
    || request.port < 1
    || request.port > 65_535
  ) throw new TypeError("Webhook HTTP request is invalid.");
  const parsed = new URL(request.url);
  const parsedHostname = parsed.hostname.startsWith("[")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const port = parsed.port === "" ? 443 : Number(parsed.port);
  if (
    parsed.protocol !== "https:"
    || parsedHostname !== request.hostname
    || port !== request.port
    || parsed.username !== ""
    || parsed.password !== ""
  ) throw new TypeError("Webhook HTTP request target is invalid.");
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      !/^[a-z0-9-]+$/u.test(name)
      || typeof value !== "string"
      || value.length > 4_096
      || /[\r\n]/u.test(value)
    ) throw new TypeError("Webhook HTTP header is invalid.");
  }
  return parsed;
}

export function createNodeWebhookHttpTransport(config: Readonly<{
  timeoutMilliseconds?: number;
  maximumResponseBytes?: number;
  request?: HttpsRequest;
}> = {}): WebhookHttpTransport {
  if (typeof config !== "object" || config === null) {
    throw new TypeError("Webhook HTTP transport configuration is invalid.");
  }
  const timeoutMilliseconds = integer(
    config.timeoutMilliseconds ?? 10_000,
    "Webhook HTTP timeout",
    60_000,
  );
  const maximumResponseBytes = integer(
    config.maximumResponseBytes ?? 65_536,
    "Webhook maximum response bytes",
    1_048_576,
  );
  const request = config.request ?? httpsRequest;
  if (typeof request !== "function") {
    throw new TypeError("Webhook HTTPS request boundary is invalid.");
  }
  return Object.freeze({
    post(input: WebhookHttpRequest) {
      const parsed = validateRequest(input);
      if (input.signal?.aborted === true) {
        return Promise.reject(error("WEBHOOK_ABORTED"));
      }
      const startedAt = Date.now();
      return new Promise<WebhookHttpResponse>((resolve, reject) => {
        let settled = false;
        let responseBytes = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let outgoing: ReturnType<HttpsRequest> | undefined;
        const abort = () => {
          outgoing?.destroy();
          settle({ failure: error("WEBHOOK_ABORTED") });
        };
        const settle = (
          outcome: Readonly<{ response: WebhookHttpResponse }> | Readonly<{ failure: unknown }>,
        ) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          input.signal?.removeEventListener("abort", abort);
          if ("failure" in outcome) reject(outcome.failure);
          else resolve(outcome.response);
        };
        const options: RequestOptions = {
          protocol: "https:",
          hostname: input.hostname,
          port: input.port,
          method: "POST",
          path: `${parsed.pathname}${parsed.search}`,
          headers: input.headers,
          ...(isIP(input.hostname) === 0 ? { servername: input.hostname } : {}),
          agent: false,
          lookup(_hostname, _options, callback) {
            callback(null, input.address, input.family);
          },
        };
        outgoing = request(options, (incoming) => {
          const status = incoming.statusCode;
          if (status === undefined) {
            incoming.destroy();
            settle({ failure: error("WEBHOOK_CONNECTION_FAILED") });
            return;
          }
          const metadata = () => Object.freeze({
            status,
            contentType: contentType(incoming.headers["content-type"]),
            bodyBytes: responseBytes,
            durationMilliseconds: Math.min(
              Math.max(0, Date.now() - startedAt),
              60_000,
            ),
          });
          incoming.on("data", (chunk: Buffer | string) => {
            responseBytes = Math.min(
              maximumResponseBytes + 1,
              responseBytes + Buffer.byteLength(chunk),
            );
            if (responseBytes > maximumResponseBytes) {
              incoming.destroy();
              settle({ response: metadata() });
            }
          });
          incoming.once("end", () => settle({ response: metadata() }));
          incoming.once("error", () => {
            if (!settled) settle({ failure: error("WEBHOOK_CONNECTION_FAILED") });
          });
          incoming.resume();
        });
        timer = setTimeout(() => {
          outgoing?.destroy();
          settle({ failure: error("WEBHOOK_TIMEOUT") });
        }, timeoutMilliseconds);
        timer.unref?.();
        input.signal?.addEventListener("abort", abort, { once: true });
        if (input.signal?.aborted === true) {
          abort();
          return;
        }
        outgoing.once("error", () => {
          if (!settled) settle({
            failure: input.signal?.aborted === true
              ? error("WEBHOOK_ABORTED")
              : error("WEBHOOK_CONNECTION_FAILED"),
          });
        });
        outgoing.end(Buffer.from(input.body));
      });
    },
  });
}
