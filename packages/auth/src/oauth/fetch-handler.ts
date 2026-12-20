import { readBoundedRequestBody, RequestBodyError } from "@reserbase/core";
import {
  IncomingMessage,
  ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

import type Provider from "oidc-provider";

const maximumRequestBodyBytes = 1024 * 1024;

class MemorySocket extends Duplex {
  readonly encrypted: boolean;
  #released = false;

  constructor(encrypted: boolean) {
    super({ allowHalfOpen: true, autoDestroy: false });
    this.encrypted = encrypted;
  }

  override _read() {
    // IncomingMessage receives its request body through push() below.
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    callback();
  }

  override destroy(error?: Error): this {
    if (this.#released) return super.destroy(error);
    if (error != null) {
      queueMicrotask(() => this.emit("error", error));
    }
    return this;
  }

  release() {
    this.#released = true;
    super.destroy();
  }

  setTimeout() {
    return this;
  }

  setNoDelay() {
    return this;
  }

  setKeepAlive() {
    return this;
  }
}

function relativeProviderPath(requestUrl: URL, issuer: URL) {
  if (requestUrl.origin !== issuer.origin) {
    throw new TypeError("OAuth request origin does not match the issuer.");
  }
  const issuerPath = issuer.pathname === "/"
    ? ""
    : issuer.pathname.replace(/\/$/u, "");
  if (
    requestUrl.pathname !== issuerPath
    && !requestUrl.pathname.startsWith(`${issuerPath}/`)
  ) {
    throw new TypeError("OAuth request path is outside the issuer mount.");
  }
  return `${requestUrl.pathname.slice(issuerPath.length) || "/"}`
    + requestUrl.search;
}

function webResponse(
  outgoing: ServerResponse,
  responseChunks: readonly Buffer[],
  requestMethod: string,
): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(outgoing.getHeaders())) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, String(entry));
    } else if (value !== undefined) {
      headers.append(name, String(value));
    }
  }
  headers.delete("connection");
  headers.delete("transfer-encoding");
  const status = outgoing.statusCode;
  const bodyAllowed = requestMethod !== "HEAD"
    && status !== 204
    && status !== 205
    && status !== 304;
  return new Response(
    bodyAllowed ? Uint8Array.from(Buffer.concat(responseChunks)) : null,
    {
      headers,
      status,
    },
  );
}

function responseChunk(value: unknown, encoding: unknown) {
  if (
    value === undefined
    || value === null
    || typeof value === "function"
  ) {
    return undefined;
  }
  if (typeof value === "string") {
    return Buffer.from(
      value,
      typeof encoding === "string" ? encoding as BufferEncoding : "utf8",
    );
  }
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError("OAuth response body is invalid.");
}

async function createNodeExchange(request: Request, issuer: URL) {
  const requestUrl = new URL(request.url);
  const providerPath = relativeProviderPath(requestUrl, issuer);
  const bytes = await readBoundedRequestBody(request, maximumRequestBodyBytes);
  const requestBody = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const socket = new MemorySocket(issuer.protocol === "https:");
  const nodeSocket = socket as unknown as Socket;
  const incoming = new IncomingMessage(nodeSocket);
  incoming.method = request.method;
  incoming.url = providerPath;
  (incoming as IncomingMessage & { originalUrl?: string }).originalUrl =
    `${requestUrl.pathname}${requestUrl.search}`;
  const headers = Object.fromEntries(request.headers);
  // The embedded provider derives its request URLs from this synthetic exchange.
  headers.host = issuer.host;
  for (const name of Object.keys(headers)) {
    if (name === "forwarded" || name.startsWith("x-forwarded-")) {
      delete headers[name];
    }
  }
  delete headers["transfer-encoding"];
  if (request.body !== null || headers["content-length"] !== undefined) {
    headers["content-length"] = String(requestBody.byteLength);
  }
  incoming.headers = headers;
  incoming.rawHeaders = Object.entries(headers).flatMap(([name, value]) => [
    name,
    value,
  ]);

  const outgoing = new ServerResponse(incoming);
  outgoing.assignSocket(nodeSocket);
  const responseChunks: Buffer[] = [];
  let resolveFinished!: () => void;
  let rejectFinished!: (error: Error) => void;
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });
  const originalWrite = outgoing.write.bind(outgoing);
  outgoing.write = ((...arguments_: Parameters<typeof outgoing.write>) => {
    const chunk = responseChunk(arguments_[0], arguments_[1]);
    if (chunk !== undefined) responseChunks.push(chunk);
    return Reflect.apply(originalWrite, outgoing, arguments_) as boolean;
  }) as typeof outgoing.write;
  const originalEnd = outgoing.end.bind(outgoing);
  outgoing.end = ((...arguments_: Parameters<typeof outgoing.end>) => {
    const chunk = responseChunk(arguments_[0], arguments_[1]);
    if (chunk !== undefined) responseChunks.push(chunk);
    const result = Reflect.apply(
      originalEnd,
      outgoing,
      arguments_,
    ) as ServerResponse;
    setImmediate(resolveFinished);
    return result;
  }) as typeof outgoing.end;
  outgoing.once("finish", () => {
    if (outgoing.writableEnded) resolveFinished();
  });
  outgoing.once("close", () => {
    if (outgoing.writableEnded) setImmediate(resolveFinished);
  });
  outgoing.once("error", rejectFinished);
  socket.once("error", rejectFinished);
  // The Fetch bridge has already received the entire HTTP message.
  incoming.complete = true;
  incoming.push(requestBody);
  incoming.push(null);

  return {
    incoming,
    outgoing,
    async response() {
      try {
        await finished;
        return webResponse(outgoing, responseChunks, request.method);
      } finally {
        socket.release();
      }
    },
  };
}

export async function executeOAuthInteractionCommand<T>(
  request: Request,
  issuerValue: string,
  command: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<T>,
) {
  if (!(request instanceof Request) || typeof command !== "function") {
    throw new TypeError("OAuth interaction request is invalid.");
  }
  const exchange = await createNodeExchange(request, new URL(issuerValue));
  let result: T;
  try {
    result = await command(exchange.incoming, exchange.outgoing);
  } catch (error) {
    if (!exchange.outgoing.writableEnded) {
      exchange.outgoing.statusCode = 500;
      exchange.outgoing.end();
    }
    await exchange.response().catch(() => undefined);
    throw error;
  }
  if (!exchange.outgoing.writableEnded) {
    exchange.outgoing.statusCode = 204;
    exchange.outgoing.end();
  }
  return Object.freeze({
    result,
    response: await exchange.response(),
  });
}

export function createOAuthFetchHandler(
  provider: Provider,
  issuerValue: string,
) {
  const issuer = new URL(issuerValue);
  const callback = provider.callback();

  return async function handle(request: Request): Promise<Response> {
    if (!(request instanceof Request)) {
      throw new TypeError("OAuth protocol request is invalid.");
    }
    let exchange: Awaited<ReturnType<typeof createNodeExchange>>;
    try {
      exchange = await createNodeExchange(request, issuer);
    } catch (error) {
      if (error instanceof RequestBodyError) {
        return new Response(null, { status: error.status });
      }
      throw error;
    }

    callback(exchange.incoming, exchange.outgoing);
    return exchange.response();
  };
}
