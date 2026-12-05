import {
  createNotificationSafeFailureMetadata,
  type NotificationSafeFailureCode,
  type NotificationSafeFailureMetadata,
  type ProbePort,
} from "@reserbase/core";
import { isIP } from "node:net";
import { createConnection, type Socket } from "node:net";
import { connect as createTlsConnection, type TLSSocket } from "node:tls";

const DELIVERY_ID = /^[a-f0-9]{64}$/u;
const MAXIMUM_MESSAGE_BYTES = Object.freeze({
  html: 32_768,
  subject: 998,
  text: 16_384,
});

export interface SmtpCredentials {
  readonly username: string;
  readonly password: string;
}

export interface SmtpCredentialSource {
  resolve(signal?: AbortSignal): Promise<SmtpCredentials>;
}

export interface SmtpTransportConfig {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly senderAddress: string;
  readonly credentials?: SmtpCredentials;
  readonly credentialSource?: SmtpCredentialSource;
  readonly connectionTimeoutMilliseconds: number;
  readonly commandTimeoutMilliseconds: number;
  readonly totalTimeoutMilliseconds: number;
}

export interface SmtpMessage {
  readonly deliveryId: string;
  readonly messageId: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string | null;
}

export interface SmtpTransport {
  send(
    message: SmtpMessage,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<Readonly<{ accepted: true }>>;
  probe(options?: Readonly<{ signal?: AbortSignal }>): Promise<void>;
}

export class SmtpTransportError extends Error {
  readonly failure: NotificationSafeFailureMetadata;

  constructor(code: NotificationSafeFailureCode) {
    const failure = createNotificationSafeFailureMetadata(code);
    super(failure.message);
    this.name = "SmtpTransportError";
    this.failure = failure;
  }
}

class SmtpOperationError extends Error {
  constructor(readonly code: NotificationSafeFailureCode) {
    super(code);
  }
}

const MAXIMUM_REPLY_LINES = 100;
const MAXIMUM_REPLY_BYTES = 65_536;

function operationError(code: NotificationSafeFailureCode): never {
  throw new SmtpOperationError(code);
}

function boundedString(
  value: unknown,
  label: string,
  maximumBytes: number,
): string {
  if (
    typeof value !== "string"
    || value.trim().length === 0
    || Buffer.byteLength(value, "utf8") > maximumBytes
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function validateAddress(value: unknown, label: string): string {
  const address = boundedString(value, label, 320);
  if (
    /\r|\n/u.test(address)
    || !/^[\x21-\x7e]+$/u.test(address)
    || !/^[^\s<>@]+@[^\s<>@]+$/u.test(address)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return address;
}

function validateTimeout(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 300_000) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as number;
}

function requireEncryptedCredentials(config: SmtpTransportConfig) {
  if (config.secure !== true && (config.credentials !== undefined || config.credentialSource !== undefined)) {
    throw new TypeError("SMTP credentials require implicit TLS.");
  }
}

function validateConfig(config: SmtpTransportConfig) {
  requireEncryptedCredentials(config);
  const host = boundedString(config.host, "SMTP host", 255);
  if (/\r|\n|\s/u.test(host)) throw new TypeError("SMTP host is invalid.");
  if (!Number.isSafeInteger(config.port) || config.port < 1 || config.port > 65_535) {
    throw new TypeError("SMTP port is invalid.");
  }
  if (typeof config.secure !== "boolean") {
    throw new TypeError("SMTP secure setting is invalid.");
  }
  if (config.credentials !== undefined && config.credentialSource !== undefined) {
    throw new TypeError("SMTP credentials must have one source.");
  }
  return Object.freeze({
    host,
    port: config.port,
    secure: config.secure,
    senderAddress: validateAddress(config.senderAddress, "SMTP sender address"),
    credentials: config.credentials,
    credentialSource: config.credentialSource,
    connectionTimeoutMilliseconds: validateTimeout(
      config.connectionTimeoutMilliseconds,
      "SMTP connection timeout",
    ),
    commandTimeoutMilliseconds: validateTimeout(
      config.commandTimeoutMilliseconds,
      "SMTP command timeout",
    ),
    totalTimeoutMilliseconds: validateTimeout(
      config.totalTimeoutMilliseconds,
      "SMTP total timeout",
    ),
  });
}

function validateMessage(message: SmtpMessage) {
  if (typeof message !== "object" || message === null) {
    throw new TypeError("SMTP message is invalid.");
  }
  const deliveryId = boundedString(message.deliveryId, "SMTP delivery identifier", 64);
  if (!DELIVERY_ID.test(deliveryId)) {
    throw new TypeError("SMTP delivery identifier is invalid.");
  }
  if (message.messageId !== `<${deliveryId}@delivery.reserbase.invalid>`) {
    throw new TypeError("SMTP Message-ID is invalid.");
  }
  const subject = boundedString(
    message.subject,
    "SMTP subject header",
    MAXIMUM_MESSAGE_BYTES.subject,
  );
  if (/\r|\n/u.test(subject)) {
    throw new TypeError("SMTP subject header is invalid.");
  }
  const text = boundedString(
    message.text,
    "SMTP text body",
    MAXIMUM_MESSAGE_BYTES.text,
  );
  const html = message.html === null
    ? null
    : boundedString(
        message.html,
        "SMTP HTML body",
        MAXIMUM_MESSAGE_BYTES.html,
      );
  return Object.freeze({
    deliveryId,
    messageId: message.messageId,
    to: validateAddress(message.to, "SMTP recipient address"),
    subject,
    text,
    html,
  });
}

function validateCredentials(credentials: SmtpCredentials): SmtpCredentials {
  if (typeof credentials !== "object" || credentials === null) {
    operationError("SMTP_AUTHENTICATION_FAILED");
  }
  const username = credentials.username;
  const password = credentials.password;
  if (
    typeof username !== "string"
    || username.length === 0
    || Buffer.byteLength(username, "utf8") > 1_024
    || /[\0\r\n]/u.test(username)
    || typeof password !== "string"
    || password.length === 0
    || Buffer.byteLength(password, "utf8") > 4_096
    || /\0/u.test(password)
  ) {
    operationError("SMTP_AUTHENTICATION_FAILED");
  }
  return Object.freeze({ username, password });
}

function timeoutDelay(
  deadline: number,
  commandTimeoutMilliseconds: number,
): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) operationError("SMTP_TIMEOUT");
  return Math.min(remaining, commandTimeoutMilliseconds);
}

function abortCode(signal: AbortSignal | undefined): NotificationSafeFailureCode {
  return signal?.aborted === true ? "SMTP_ABORTED" : "SMTP_CONNECTION_FAILED";
}

type WritableSmtpSocket = Pick<Socket, "destroy"> & Readonly<{
  write(
    value: string,
    callback: (error?: Error | null) => void,
  ): boolean;
}>;

export async function writeSmtpSocketWithDeadline(
  socket: WritableSmtpSocket,
  value: string,
  commandTimeoutMilliseconds: number,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted === true) operationError("SMTP_ABORTED");
  const delay = timeoutDelay(deadline, commandTimeoutMilliseconds);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (error?: SmtpOperationError) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error === undefined) resolve();
      else reject(error);
    };
    const onAbort = () => {
      socket.destroy();
      finish(new SmtpOperationError("SMTP_ABORTED"));
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(new SmtpOperationError("SMTP_TIMEOUT"));
    }, delay);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      socket.write(value, (error) => {
        finish(error === null || error === undefined
          ? undefined
          : new SmtpOperationError(abortCode(signal)));
      });
    } catch {
      finish(new SmtpOperationError(abortCode(signal)));
    }
  });
}

async function connectSocket(
  config: ReturnType<typeof validateConfig>,
  deadline: number,
  signal?: AbortSignal,
): Promise<Socket | TLSSocket> {
  if (signal?.aborted === true) operationError("SMTP_ABORTED");
  const socket = config.secure
    ? createTlsConnection({
        host: config.host,
        port: config.port,
        rejectUnauthorized: true,
        servername: isIP(config.host) === 0 ? config.host : undefined,
      })
    : createConnection({ host: config.host, port: config.port });
  socket.setEncoding("utf8");
  const eventName = config.secure ? "secureConnect" : "connect";
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.off(eventName, onConnect);
        socket.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new SmtpOperationError(abortCode(signal)));
      };
      const onAbort = () => {
        cleanup();
        socket.destroy();
        reject(new SmtpOperationError("SMTP_ABORTED"));
      };
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new SmtpOperationError("SMTP_TIMEOUT"));
      }, timeoutDelay(deadline, config.connectionTimeoutMilliseconds));
      socket.once(eventName, onConnect);
      socket.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

class SmtpSession {
  private buffer = "";

  constructor(
    private readonly socket: Socket | TLSSocket,
    private readonly commandTimeoutMilliseconds: number,
    private readonly deadline: number,
    private readonly signal: AbortSignal | undefined,
  ) {}

  async response(): Promise<number> {
    let code: number | undefined;
    let bytes = 0;
    for (let index = 0; index < MAXIMUM_REPLY_LINES; index += 1) {
      const line = await this.line();
      bytes += Buffer.byteLength(line, "utf8") + 2;
      const parsed = /^(\d{3})([ -])/u.exec(line);
      if (bytes > MAXIMUM_REPLY_BYTES || parsed === null) operationError("SMTP_PROTOCOL_FAILED");
      const lineCode = Number(parsed[1]);
      if (code !== undefined && lineCode !== code) operationError("SMTP_PROTOCOL_FAILED");
      code = lineCode;
      if (parsed[2] === " ") return code;
    }
    return operationError("SMTP_PROTOCOL_FAILED");
  }

  async command(command: string): Promise<number> {
    await this.write(`${command}\r\n`);
    return this.response();
  }

  async data(value: string): Promise<number> {
    await this.write(`${value}\r\n.\r\n`);
    return this.response();
  }

  close() {
    this.socket.destroy();
  }

  private async line(): Promise<string> {
    const existing = this.takeLine();
    if (existing !== null) return existing;
    if (this.signal?.aborted === true) operationError("SMTP_ABORTED");
    return new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.socket.off("data", onData);
        this.socket.off("error", onError);
        this.socket.off("close", onClose);
        this.signal?.removeEventListener("abort", onAbort);
      };
      const finish = () => {
        const line = this.takeLine();
        if (line === null) return;
        cleanup();
        resolve(line);
      };
      const onData = (chunk: string | Buffer) => {
        this.buffer += String(chunk);
        if (Buffer.byteLength(this.buffer, "utf8") > 65_536) {
          cleanup();
          reject(new SmtpOperationError("SMTP_PROTOCOL_FAILED"));
          return;
        }
        finish();
      };
      const onError = () => {
        cleanup();
        reject(new SmtpOperationError(abortCode(this.signal)));
      };
      const onClose = () => {
        cleanup();
        reject(new SmtpOperationError(abortCode(this.signal)));
      };
      const onAbort = () => {
        cleanup();
        this.socket.destroy();
        reject(new SmtpOperationError("SMTP_ABORTED"));
      };
      const timer = setTimeout(() => {
        cleanup();
        this.socket.destroy();
        reject(new SmtpOperationError("SMTP_TIMEOUT"));
      }, timeoutDelay(this.deadline, this.commandTimeoutMilliseconds));
      this.socket.on("data", onData);
      this.socket.once("error", onError);
      this.socket.once("close", onClose);
      this.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async write(value: string): Promise<void> {
    await writeSmtpSocketWithDeadline(
      this.socket,
      value,
      this.commandTimeoutMilliseconds,
      this.deadline,
      this.signal,
    );
  }

  private takeLine(): string | null {
    const boundary = this.buffer.indexOf("\r\n");
    if (boundary < 0) return null;
    const line = this.buffer.slice(0, boundary);
    this.buffer = this.buffer.slice(boundary + 2);
    return line;
  }
}

function expectCode(response: number, codes: readonly number[], failure: NotificationSafeFailureCode) {
  if (!codes.includes(response)) operationError(failure);
}

function headerSubject(value: string): string {
  const encoded = /^[\x20-\x7e]*$/u.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
  if (Buffer.byteLength(encoded, "ascii") > 998) {
    throw new TypeError("SMTP subject header is invalid.");
  }
  return encoded;
}

function normalizeBody(value: string): string {
  return value.replace(/\r\n|\r|\n/gu, "\n").split("\n").map((line) => (
    line.startsWith(".") ? `.${line}` : line
  )).join("\r\n");
}

function encodedBody(value: string) {
  const normalized = value.replace(/\r\n|\r|\n/gu, "\n");
  const lines = normalized.split("\n");
  if (
    /^[\x00-\x7f]*$/u.test(normalized)
    && lines.every((line) => Buffer.byteLength(line, "utf8") <= (
      line.startsWith(".") ? 997 : 998
    ))
  ) {
    return Object.freeze({
      encoding: "7bit",
      value: normalizeBody(value),
    });
  }
  const encoded = Buffer.from(
    normalized.replaceAll("\n", "\r\n"),
    "utf8",
  ).toString("base64");
  return Object.freeze({
    encoding: "base64",
    value: encoded.match(/.{1,76}/gu)?.join("\r\n") ?? "",
  });
}

function composeMessage(
  senderAddress: string,
  message: ReturnType<typeof validateMessage>,
): string {
  const headers = [
    `From: <${senderAddress}>`,
    `To: <${message.to}>`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${message.messageId}`,
    `Subject: ${headerSubject(message.subject)}`,
    "MIME-Version: 1.0",
  ];
  const text = encodedBody(message.text);
  if (message.html === null) {
    headers.push(
      "Content-Type: text/plain; charset=UTF-8",
      `Content-Transfer-Encoding: ${text.encoding}`,
    );
    return `${headers.join("\r\n")}\r\n\r\n${text.value}`;
  }
  const html = encodedBody(message.html);
  const boundary = `reserbase-${message.deliveryId}`;
  headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return [
    headers.join("\r\n"),
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    `Content-Transfer-Encoding: ${text.encoding}`,
    "",
    text.value,
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    `Content-Transfer-Encoding: ${html.encoding}`,
    "",
    html.value,
    `--${boundary}--`,
  ].join("\r\n");
}

async function credentialsFor(
  config: ReturnType<typeof validateConfig>,
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<SmtpCredentials | undefined> {
  if (signal?.aborted === true) operationError("SMTP_ABORTED");
  if (Date.now() >= deadline) operationError("SMTP_TIMEOUT");
  if (config.credentials !== undefined) return validateCredentials(config.credentials);
  if (config.credentialSource === undefined) return undefined;
  const controller = new AbortController();
  return new Promise<SmtpCredentials>((resolve, reject) => {
    let timedOut = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      controller.abort();
      reject(new SmtpOperationError("SMTP_ABORTED"));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      cleanup();
      controller.abort();
      reject(new SmtpOperationError("SMTP_TIMEOUT"));
    }, deadline - Date.now());
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => config.credentialSource!.resolve(controller.signal))
      .then((credentials) => {
        cleanup();
        resolve(validateCredentials(credentials));
      })
      .catch((error: unknown) => {
        cleanup();
        if (timedOut) {
          reject(new SmtpOperationError("SMTP_TIMEOUT"));
        } else if (signal?.aborted === true) {
          reject(new SmtpOperationError("SMTP_ABORTED"));
        } else if (error instanceof SmtpOperationError) {
          reject(error);
        } else {
          reject(new SmtpOperationError("SMTP_AUTHENTICATION_FAILED"));
        }
      });
  });
}

async function runSession(
  suppliedConfig: SmtpTransportConfig,
  message: ReturnType<typeof validateMessage> | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted === true) operationError("SMTP_ABORTED");
  const config = validateConfig(suppliedConfig);
  const deadline = Date.now() + config.totalTimeoutMilliseconds;
  const socket = await connectSocket(config, deadline, signal);
  const session = new SmtpSession(
    socket,
    config.commandTimeoutMilliseconds,
    deadline,
    signal,
  );
  try {
    expectCode(await session.response(), [220], "SMTP_PROTOCOL_FAILED");
    expectCode(await session.command("EHLO reserbase.invalid"), [250], "SMTP_PROTOCOL_FAILED");
    const credentials = await credentialsFor(config, signal, deadline);
    if (credentials !== undefined) {
      const encoded = Buffer.from(
        `\0${credentials.username}\0${credentials.password}`,
        "utf8",
      ).toString("base64");
      expectCode(
        await session.command(`AUTH PLAIN ${encoded}`),
        [235],
        "SMTP_AUTHENTICATION_FAILED",
      );
    }
    if (message !== undefined) {
      expectCode(
        await session.command(`MAIL FROM:<${config.senderAddress}>`),
        [250],
        "SMTP_DELIVERY_REJECTED",
      );
      expectCode(
        await session.command(`RCPT TO:<${message.to}>`),
        [250, 251],
        "SMTP_DELIVERY_REJECTED",
      );
      expectCode(await session.command("DATA"), [354], "SMTP_DELIVERY_REJECTED");
      expectCode(
        await session.data(composeMessage(config.senderAddress, message)),
        [250],
        "SMTP_DELIVERY_REJECTED",
      );
    }
    await session.command("QUIT").catch(() => undefined);
  } finally {
    session.close();
  }
}

function publicError(error: unknown): SmtpTransportError {
  if (error instanceof SmtpTransportError) return error;
  if (error instanceof SmtpOperationError) return new SmtpTransportError(error.code);
  return new SmtpTransportError("SMTP_CONNECTION_FAILED");
}

export function createSmtpTransport(config: SmtpTransportConfig): SmtpTransport {
  requireEncryptedCredentials(config);
  return Object.freeze({
    async send(message: SmtpMessage, options?: Readonly<{ signal?: AbortSignal }>) {
      let accepted: ReturnType<typeof validateMessage>;
      try {
        accepted = validateMessage(message);
        await runSession(config, accepted, options?.signal);
      } catch (error) {
        if (error instanceof TypeError) throw error;
        throw publicError(error);
      }
      return Object.freeze({ accepted: true as const });
    },
    async probe(options?: Readonly<{ signal?: AbortSignal }>) {
      try {
        await runSession(config, undefined, options?.signal);
      } catch (error) {
        if (error instanceof TypeError) throw error;
        throw publicError(error);
      }
    },
  });
}

export function createSmtpCapabilityProbe(input: Readonly<{
  required: boolean;
  transport: SmtpTransport | undefined;
  timeoutMilliseconds?: number;
}>): ProbePort {
  if (
    typeof input !== "object"
    || input === null
    || typeof input.required !== "boolean"
    || (input.transport !== undefined
      && (typeof input.transport !== "object"
        || input.transport === null
        || typeof input.transport.probe !== "function"))
  ) {
    throw new TypeError("SMTP capability probe configuration is invalid.");
  }
  const timeoutMilliseconds = input.timeoutMilliseconds === undefined
    ? 5_000
    : validateTimeout(input.timeoutMilliseconds, "SMTP capability probe timeout");
  return Object.freeze({
    async check() {
      if (input.transport === undefined) {
        return input.required
          ? Object.freeze({
              components: Object.freeze([Object.freeze({
                name: "smtp",
                status: "unavailable" as const,
                errorCode: "SMTP_NOT_CONFIGURED",
              })]),
            })
          : Object.freeze({ components: Object.freeze([]) });
      }
      try {
        const controller = new AbortController();
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (error?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error === undefined) resolve();
            else reject(error);
          };
          const timer = setTimeout(() => {
            controller.abort();
            finish(new SmtpTransportError("SMTP_TIMEOUT"));
          }, timeoutMilliseconds);
          Promise.resolve()
            .then(() => input.transport!.probe({ signal: controller.signal }))
            .then(() => finish())
            .catch((error: unknown) => finish(error));
        });
        return Object.freeze({
          components: Object.freeze([Object.freeze({
            name: "smtp",
            status: "available" as const,
          })]),
        });
      } catch (error) {
        const errorCode = error instanceof SmtpTransportError
          ? error.failure.code
          : "SMTP_CONNECTION_FAILED";
        return Object.freeze({
          components: Object.freeze([Object.freeze({
            name: "smtp",
            status: input.required ? "unavailable" as const : "degraded" as const,
            errorCode,
          })]),
        });
      }
    },
  });
}
