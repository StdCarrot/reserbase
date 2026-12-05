import { afterEach, describe, expect, test, vi } from "vitest";

import {
  createNotificationDeliveryIdentity,
  createSmtpCapabilityProbe,
  createSmtpTransport,
  SmtpTransportError,
} from "../src/index.js";
import { writeSmtpSocketWithDeadline } from "../src/transports/smtp.js";
import { startSmtpServerFixture } from "./fixtures/smtp-server.js";

const openFixtures: Array<Awaited<ReturnType<typeof startSmtpServerFixture>>> = [];

afterEach(async () => {
  await Promise.all(openFixtures.splice(0).map((fixture) => fixture.close()));
});

async function fixture(
  options?: Parameters<typeof startSmtpServerFixture>[0],
) {
  const started = await startSmtpServerFixture(options);
  openFixtures.push(started);
  return started;
}

function message() {
  const identity = createNotificationDeliveryIdentity({
    eventId: "event-1",
    channel: "SMTP",
    stableRecipientId: "recipient-1",
  });
  return {
    ...identity,
    to: "person@example.test",
    subject: "Booking created",
    text: "Plain text\n.Line",
    html: "<p>HTML</p>",
  };
}

function transport(port: number, overrides: Record<string, unknown> = {}) {
  return createSmtpTransport({
    host: "127.0.0.1",
    port,
    secure: false,
    senderAddress: "notifications@example.test",
    connectionTimeoutMilliseconds: 200,
    commandTimeoutMilliseconds: 200,
    totalTimeoutMilliseconds: 1_000,
    ...overrides,
  });
}

describe("SMTP transport contract", () => {
  test("bounds and aborts a stalled socket write", async () => {
    vi.useFakeTimers();
    try {
      let destroyed = false;
      const stalled = {
        destroy() {
          destroyed = true;
          return this;
        },
        write() { return false; },
      };
      const pending = writeSmtpSocketWithDeadline(
        stalled as never,
        "message",
        20,
        Date.now() + 1_000,
        undefined,
      );
      const assertion = expect(pending).rejects.toMatchObject({ code: "SMTP_TIMEOUT" });
      await vi.advanceTimersByTimeAsync(20);
      await assertion;
      expect(destroyed).toBe(true);

      destroyed = false;
      const controller = new AbortController();
      const aborted = writeSmtpSocketWithDeadline(
        stalled as never,
        "message",
        1_000,
        Date.now() + 1_000,
        controller.signal,
      );
      const abortedAssertion = expect(aborted).rejects.toMatchObject({
        code: "SMTP_ABORTED",
      });
      controller.abort();
      await abortedAssertion;
      expect(destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("requires encrypted SMTP when using either credential source", async () => {
    const server = await fixture();
    expect(() => transport(server.port, {
      credentials: { username: "fixture-user", password: "fixture-password" },
    })).toThrow(/TLS/u);
    const resolve = vi.fn();
    expect(() => transport(server.port, {
      credentialSource: { resolve },
    })).toThrow(/TLS/u);
    expect(resolve).not.toHaveBeenCalled();
    expect(server.connectionCount).toBe(0);
  });

  test("rejects a relay reply that exceeds the multiline reply bound", async () => {
    const server = await fixture({ greetingLines: 101 });
    await expect(transport(server.port).probe()).rejects.toMatchObject({
      failure: { code: "SMTP_PROTOCOL_FAILED" },
    });
  });

  test("sends one bounded message with its stable Message-ID", async () => {
    const server = await fixture();
    await expect(transport(server.port).send(message()))
      .resolves.toEqual({ accepted: true });
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]?.data).toContain(
      `Message-ID: ${message().messageId}`,
    );
    expect(server.messages[0]?.data).toContain("Subject: Booking created");
    expect(server.messages[0]?.data).toContain(".Line");
    expect(server.messages[0]?.rawData).toContain("..Line");
  });

  test("encodes localized bodies without requiring an SMTP 8BITMIME extension", async () => {
    const server = await fixture();
    await transport(server.port).send({
      ...message(),
      subject: "예약 생성",
      text: "예약이 생성되었습니다.",
      html: null,
    });
    expect(server.messages[0]?.rawData).toContain("Subject: =?UTF-8?B?");
    expect(server.messages[0]?.rawData).toContain(
      "Content-Transfer-Encoding: base64",
    );
    expect(server.messages[0]?.rawData).not.toContain("예약이 생성되었습니다.");
  });

  test("rejects header injection before opening a socket", async () => {
    const server = await fixture();
    await expect(transport(server.port).send({
      ...message(),
      subject: "Safe\r\nBcc: stolen@example.test",
    })).rejects.toThrow(/header/iu);
    await expect(transport(server.port, {
      senderAddress: "safe@example.test\r\nBcc: stolen@example.test",
    }).send(message())).rejects.toThrow(/sender/iu);
    await expect(transport(server.port).send({
      ...message(),
      to: "사용자@example.test",
    })).rejects.toThrow(/recipient/iu);
    await expect(transport(server.port).send({
      ...message(),
      text: " ",
    })).rejects.toThrow(/text/iu);
    await expect(transport(server.port).send({
      ...message(),
      html: "",
    })).rejects.toThrow(/HTML/iu);
    expect(server.connectionCount).toBe(0);
  });

  test("authenticates against a trusted implicit TLS relay", async () => {
    const server = await fixture({ tls: true });
    await expect(transport(server.port, {
      secure: true,
      credentials: { username: "fixture-user", password: "fixture-password" },
    }).send(message())).resolves.toEqual({ accepted: true });
    expect(server.messages[0]?.commands.some((line) => line.startsWith("AUTH PLAIN "))).toBe(true);
  });

  test("returns library-owned credential-free authentication failures", async () => {
    const server = await fixture({ tls: true, rejectAuthentication: true });
    const smtp = transport(server.port, {
      secure: true,
      credentials: {
        username: "smtp-user",
        password: "top-secret-password",
      },
    });
    let failure: unknown;
    try {
      await smtp.send(message());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SmtpTransportError);
    expect(failure).toMatchObject({
      failure: { code: "SMTP_AUTHENTICATION_FAILED" },
    });
    expect(String(failure)).not.toContain("top-secret-password");
    expect(JSON.stringify(failure)).not.toContain("top-secret-password");
  });

  test("bounds connection waits and honors an already-aborted signal", async () => {
    const server = await fixture({ hangAfterConnect: true });
    await expect(transport(server.port, {
      commandTimeoutMilliseconds: 30,
      totalTimeoutMilliseconds: 60,
    }).send(message())).rejects.toMatchObject({
      failure: { code: "SMTP_TIMEOUT" },
    });

    const controller = new AbortController();
    controller.abort();
    await expect(transport(server.port).send(message(), {
      signal: controller.signal,
    })).rejects.toMatchObject({
      failure: { code: "SMTP_ABORTED" },
    });
  });

  test("includes the secret boundary in the total deadline and aborts its signal", async () => {
    const server = await fixture({ tls: true });
    let sourceSignal: AbortSignal | undefined;
    await expect(transport(server.port, {
      secure: true,
      totalTimeoutMilliseconds: 500,
      credentialSource: {
        async resolve(signal?: AbortSignal) {
          sourceSignal = signal;
          return new Promise(() => undefined);
        },
      },
    }).probe()).rejects.toMatchObject({
      failure: { code: "SMTP_TIMEOUT" },
    });
    expect(sourceSignal?.aborted).toBe(true);
  });

  test("reports optional and required SMTP readiness without raw errors", async () => {
    expect(() => createSmtpCapabilityProbe({
      required: "yes",
      transport: undefined,
    } as never)).toThrow(/configuration/iu);
    await expect(createSmtpCapabilityProbe({
      required: false,
      transport: undefined,
    }).check()).resolves.toEqual({ components: [] });
    await expect(createSmtpCapabilityProbe({
      required: true,
      transport: undefined,
    }).check()).resolves.toEqual({
      components: [{
        name: "smtp",
        status: "unavailable",
        errorCode: "SMTP_NOT_CONFIGURED",
      }],
    });

    const healthy = await fixture();
    await expect(createSmtpCapabilityProbe({
      required: true,
      transport: transport(healthy.port),
    }).check()).resolves.toEqual({
      components: [{ name: "smtp", status: "available" }],
    });

    const unhealthy = await fixture({ tls: true, rejectAuthentication: true });
    const rejected = transport(unhealthy.port, {
      secure: true,
      credentials: { username: "user", password: "probe-secret" },
    });
    await expect(createSmtpCapabilityProbe({
      required: false,
      transport: rejected,
    }).check()).resolves.toEqual({
      components: [{
        name: "smtp",
        status: "degraded",
        errorCode: "SMTP_AUTHENTICATION_FAILED",
      }],
    });
    await expect(createSmtpCapabilityProbe({
      required: true,
      transport: rejected,
    }).check()).resolves.toEqual({
      components: [{
        name: "smtp",
        status: "unavailable",
        errorCode: "SMTP_AUTHENTICATION_FAILED",
      }],
    });

    vi.useFakeTimers();
    try {
      const hanging = createSmtpCapabilityProbe({
        required: false,
        timeoutMilliseconds: 20,
        transport: {
          async probe() { return new Promise<void>(() => undefined); },
        },
      } as never).check();
      const outcome = Promise.race([
        hanging,
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 21)),
      ]);
      await vi.advanceTimersByTimeAsync(21);
      await expect(outcome).resolves.toEqual({
        components: [{
          name: "smtp",
          status: "degraded",
          errorCode: "SMTP_TIMEOUT",
        }],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
