import {
  IncomingMessage,
  ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";

import type Provider from "oidc-provider";

const maximumRequestBodyBytes = 1024 * 1024;

class MemorySocket extends Duplex {
  readonly responseChunks: Buffer[] = [];

  override _read() {
    // IncomingMessage receives its request body through push() below.
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ) {
    this.responseChunks.push(
      Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding),
    );
    callback();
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

function decodeChunkedBody(body: Buffer) {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf("\r\n", offset, "utf8");
    if (lineEnd < 0) {
      throw new TypeError("OAuth response chunk framing is invalid.");
    }
    const sizeText = body.subarray(offset, lineEnd).toString("ascii")
      .split(";", 1)[0]!;
    const size = Number.parseInt(sizeText, 16);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TypeError("OAuth response chunk size is invalid.");
    }
    offset = lineEnd + 2;
    if (size === 0) {
      return Buffer.concat(chunks);
    }
    const nextOffset = offset + size;
    if (
      nextOffset + 2 > body.length
      || body.subarray(nextOffset, nextOffset + 2).toString("ascii") !== "\r\n"
    ) {
      throw new TypeError("OAuth response chunk is truncated.");
    }
    chunks.push(body.subarray(offset, nextOffset));
    offset = nextOffset + 2;
  }
  throw new TypeError("OAuth response chunk terminator is missing.");
}

function parseNodeResponse(
  rawResponse: Buffer,
  requestMethod: string,
): Response {
  const headerEnd = rawResponse.indexOf("\r\n\r\n", 0, "utf8");
  if (headerEnd < 0) {
    throw new TypeError("OAuth response headers are invalid.");
  }
  const headerLines = rawResponse.subarray(0, headerEnd)
    .toString("latin1")
    .split("\r\n");
  const statusMatch = /^HTTP\/1\.[01] ([0-9]{3})(?: .*)?$/u.exec(
    headerLines.shift() ?? "",
  );
  if (statusMatch === null) {
    throw new TypeError("OAuth response status is invalid.");
  }
  const status = Number(statusMatch[1]);
  const headers = new Headers();
  for (const line of headerLines) {
    const separator = line.indexOf(":");
    if (separator <= 0) {
      throw new TypeError("OAuth response header is invalid.");
    }
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (
      name.toLowerCase() !== "transfer-encoding"
      && name.toLowerCase() !== "connection"
    ) {
      headers.append(name, value);
    }
  }
  const framedBody = rawResponse.subarray(headerEnd + 4);
  const body = headerLines.some((line) => (
    line.toLowerCase() === "transfer-encoding: chunked"
  ))
    ? decodeChunkedBody(framedBody)
    : framedBody;
  const bodyAllowed = requestMethod !== "HEAD"
    && status !== 204
    && status !== 205
    && status !== 304;
  return new Response(bodyAllowed ? Uint8Array.from(body) : null, {
    headers,
    status,
  });
}

async function createNodeExchange(request: Request, issuer: URL) {
  const requestUrl = new URL(request.url);
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null
    && (
      !/^[0-9]+$/u.test(declaredLength)
      || Number(declaredLength) > maximumRequestBodyBytes
    )
  ) {
    throw new RangeError("OAuth request body is too large.");
  }
  const requestBody = request.body === null
    ? Buffer.alloc(0)
    : Buffer.from(await request.arrayBuffer());
  if (requestBody.byteLength > maximumRequestBodyBytes) {
    throw new RangeError("OAuth request body is too large.");
  }

  const socket = new MemorySocket();
  const nodeSocket = socket as unknown as Socket;
  const incoming = new IncomingMessage(nodeSocket);
  incoming.method = request.method;
  incoming.url = relativeProviderPath(requestUrl, issuer);
  (incoming as IncomingMessage & { originalUrl?: string }).originalUrl =
    `${requestUrl.pathname}${requestUrl.search}`;
  const headers = Object.fromEntries(request.headers);
  headers.host ??= requestUrl.host;
  if (requestBody.byteLength > 0) {
    headers["content-length"] = String(requestBody.byteLength);
  }
  incoming.headers = headers;
  incoming.rawHeaders = Object.entries(headers).flatMap(([name, value]) => [
    name,
    value,
  ]);

  const outgoing = new ServerResponse(incoming);
  outgoing.assignSocket(nodeSocket);
  const finished = new Promise<void>((resolve, reject) => {
    outgoing.once("finish", resolve);
    outgoing.once("error", reject);
    socket.once("error", reject);
  });
  incoming.push(requestBody);
  incoming.push(null);

  return {
    incoming,
    outgoing,
    async response() {
      await finished;
      return parseNodeResponse(
        Buffer.concat(socket.responseChunks),
        request.method,
      );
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
      if (error instanceof RangeError) {
        return new Response(null, { status: 413 });
      }
      throw error;
    }

    callback(exchange.incoming, exchange.outgoing);
    return exchange.response();
  };
}
