import type Provider from "oidc-provider";
import { expect, test, vi } from "vitest";

import {
  createOAuthFetchHandler,
  executeOAuthInteractionCommand,
} from "../src/oauth/fetch-handler.js";

const issuer = "https://auth.example.test";

test("passes an accepted streamed OAuth form to the provider with its actual length", async () => {
  const received = vi.fn();
  const provider = {
    callback() {
      return (async (request, response) => {
        const parts: Buffer[] = [];
        for await (const part of request) parts.push(part);
        received(request.headers, Buffer.concat(parts).toString("utf8"));
        response.statusCode = 204;
        response.end();
      }) satisfies ReturnType<Provider["callback"]>;
    },
  } as Provider;
  const handle = createOAuthFetchHandler(provider, issuer);

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("grant_type="));
      controller.enqueue(encoder.encode("refresh_token"));
      controller.close();
    },
  });
  const init = {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    duplex: "half",
  };

  await expect(handle(new Request(`${issuer}/token`, init))).resolves.toMatchObject({
    status: 204,
  });
  expect(received).toHaveBeenCalledWith(
    expect.objectContaining({ "content-length": "24" }),
    "grant_type=refresh_token",
  );
});

test("passes protocol headers to an interaction command with canonical ingress metadata", async () => {
  const { result, response } = await executeOAuthInteractionCommand(
    new Request(`${issuer}/interaction/example`, { headers: {
      host: "auth-service.example.test:8080",
      forwarded: "host=ingress.example.test;proto=http",
      "x-forwarded-host": "ingress.example.test",
      "x-forwarded-proto": "http",
      "x-forwarded-port": "8080",
      cookie: "interaction=example",
      origin: "https://client.example.test",
      "user-agent": "test-client",
    } }),
    issuer,
    async (incoming) => ({
      headers: incoming.headers,
      rawHeaders: incoming.rawHeaders,
    }),
  );

  expect(response.status).toBe(204);
  expect(result.headers).toEqual({
    host: "auth.example.test",
    cookie: "interaction=example",
    origin: "https://client.example.test",
    "user-agent": "test-client",
  });
  expect(result.rawHeaders).toEqual([
    "cookie", "interaction=example",
    "host", "auth.example.test",
    "origin", "https://client.example.test",
    "user-agent", "test-client",
  ]);
});
