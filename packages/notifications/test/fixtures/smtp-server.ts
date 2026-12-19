import { createServer, type Socket } from "node:net";
import { createServer as createTlsServer, getCACertificates, setDefaultCACertificates } from "node:tls";

import { createSmtpTlsIdentity } from "./smtp-tls-identity.js";

export interface CapturedSmtpMessage {
  readonly commands: readonly string[];
  readonly data: string;
  readonly rawData: string;
}

export async function startSmtpServerFixture(options: Readonly<{
  hangAfterConnect?: boolean;
  greetingLines?: number;
  tls?: boolean;
  rejectAuthentication?: boolean;
  dropFirstDataAcknowledgement?: boolean;
}> = {}) {
  const messages: CapturedSmtpMessage[] = [];
  const sockets = new Set<Socket>();
  let connectionCount = 0;
  const session = (socket: Socket) => {
    connectionCount += 1;
    sockets.add(socket);
    socket.setEncoding("utf8");
    socket.once("close", () => sockets.delete(socket));
    if (options.hangAfterConnect) return;
    socket.write("220-smtp.fixture\r\n".repeat(options.greetingLines ?? 0) + "220 smtp.fixture ESMTP\r\n");
    let buffer = "";
    let dataLines: string[] | null = null;
    const commands: string[] = [];
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      while (buffer.includes("\r\n")) {
        const boundary = buffer.indexOf("\r\n");
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (dataLines !== null) {
          if (line === ".") {
            messages.push(Object.freeze({
              commands: Object.freeze([...commands]),
              data: dataLines.map((entry) => (
                entry.startsWith("..") ? entry.slice(1) : entry
              )).join("\r\n"),
              rawData: dataLines.join("\r\n"),
            }));
            dataLines = null;
            if (options.dropFirstDataAcknowledgement && messages.length === 1) {
              socket.destroy();
              return;
            }
            socket.write("250 2.0.0 accepted\r\n");
          } else {
            dataLines.push(line);
          }
          continue;
        }
        commands.push(line);
        if (line.startsWith("EHLO ")) {
          socket.write("250-smtp.fixture\r\n250 AUTH PLAIN\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          socket.write(options.rejectAuthentication
            ? "535 5.7.8 authentication rejected\r\n"
            : "235 2.7.0 authenticated\r\n");
        } else if (line.startsWith("MAIL FROM:")) {
          socket.write("250 2.1.0 sender accepted\r\n");
        } else if (line.startsWith("RCPT TO:")) {
          socket.write("250 2.1.5 recipient accepted\r\n");
        } else if (line === "DATA") {
          dataLines = [];
          socket.write("354 end with dot\r\n");
        } else if (line === "QUIT") {
          socket.end("221 2.0.0 bye\r\n");
        } else {
          socket.write("500 5.5.2 unsupported command\r\n");
        }
      }
    });
  };
  const identity = options.tls ? createSmtpTlsIdentity() : undefined;
  const server = identity === undefined ? createServer(session) : createTlsServer(identity, session);
  const originalCertificates = identity === undefined ? undefined : getCACertificates();
  if (originalCertificates !== undefined && identity !== undefined) {
    setDefaultCACertificates([...originalCertificates, identity.cert]);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new TypeError("SMTP fixture did not allocate a TCP port.");
  }
  return Object.freeze({
    get connectionCount() { return connectionCount; },
    messages,
    port: address.port,
    async close() {
      if (originalCertificates !== undefined) setDefaultCACertificates(originalCertificates);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => (
        error === undefined ? resolve() : reject(error)
      )));
    },
  });
}
