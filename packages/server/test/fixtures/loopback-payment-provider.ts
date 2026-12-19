import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type {
  PaymentProvider,
  PaymentProviderCreateInput,
  PaymentProviderEvent,
  PaymentProviderIntentKind,
  PaymentProviderRefundInput,
} from "@reserbase/core";
import { requireProviderEvent } from "@reserbase/payments";

type DispatchInput = PaymentProviderCreateInput | PaymentProviderRefundInput;

interface LedgerEntry {
  readonly input: DispatchInput;
  readonly event: PaymentProviderEvent;
}

export async function startLoopbackPaymentProvider({
  ledgerPath,
  dropAcknowledgement,
  signingKey,
}: Readonly<{
  ledgerPath: string;
  dropAcknowledgement: PaymentProviderIntentKind;
  signingKey: string;
}>) {
  appendFileSync(ledgerPath, "");
  const readLedger = () => readFileSync(ledgerPath, "utf8").trim().split("\n")
    .filter(Boolean).map((line) => JSON.parse(line) as LedgerEntry);
  const requests: DispatchInput[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || (request.url !== "/payments" && request.url !== "/refunds")) {
        response.writeHead(404).end();
        return;
      }
      const intentKind = request.url === "/payments" ? "PAYMENT" : "REFUND";

      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input: DispatchInput = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(input);
      const intentId = "refundIntentId" in input ? input.refundIntentId : input.paymentIntentId;
      const previous = readLedger().find(({ event }) => (
        event.organizationId === input.organizationId
        && event.intentKind === intentKind
        && event.reserbaseIntentId === intentId
      ));
      if (previous && JSON.stringify(previous.input) !== JSON.stringify(input)) {
        response.writeHead(409).end();
        return;
      }
      const kind = intentKind === "PAYMENT" ? "CAPTURED" : "SUCCEEDED";
      const event = previous?.event ?? {
        amountMinor: input.amountMinor,
        currency: input.currency,
        eventId: randomUUID(),
        intentKind,
        kind,
        organizationId: input.organizationId,
        providerReference: `loopback-${intentKind.toLowerCase()}-${intentId}`,
        providerSequence: 1,
        reserbaseIntentId: intentId,
      };
      if (!previous) {
        // The provider commits the effect before the response can be lost.
        appendFileSync(ledgerPath, `${JSON.stringify({ input, event })}\n`, { flush: true });
        if (intentKind === dropAcknowledgement) {
          request.socket.destroy();
          return;
        }
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        kind: event.kind,
        providerReference: event.providerReference,
        providerSequence: event.providerSequence,
        simulation: true,
      }));
    })().catch(() => response.writeHead(500).end());
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;

  async function dispatch<T>(path: string, input: DispatchInput, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
    });
    if (!response.ok) throw Object.assign(new Error("Loopback provider rejected the request."), {
      code: "PROVIDER_REJECTED",
    });
    return response.json() as Promise<T>;
  }

  function signature(body: Uint8Array) {
    return createHmac("sha256", signingKey).update(body).digest("hex");
  }

  async function unsupported(): Promise<never> {
    throw new Error("This fixture supports dispatch and callback verification.");
  }

  const provider: PaymentProvider = {
    createIntent: (input, { signal }) => dispatch("/payments", input, signal),
    refund: (input, { signal }) => dispatch("/refunds", input, signal),
    cancel: unsupported,
    reconcilePayment: unsupported,
    reconcileRefund: unsupported,
    async verifyWebhook({ body, signature: supplied }) {
      if (!/^[a-f0-9]{64}$/u.test(supplied)
        || !timingSafeEqual(Buffer.from(supplied, "hex"), Buffer.from(signature(body), "hex"))) {
        throw new Error("Invalid loopback provider signature.");
      }
      return requireProviderEvent(JSON.parse(Buffer.from(body).toString("utf8")));
    },
  };
  return {
    provider,
    requests,
    readLedger,
    callback(event: PaymentProviderEvent) {
      const body = Buffer.from(JSON.stringify(event));
      return { body, signature: signature(body) };
    },
    async close() {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
