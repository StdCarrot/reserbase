import { createHash } from "node:crypto";

function bounded(value: unknown, label: string, maximum: number) {
  if (
    typeof value !== "string"
    || value.length === 0
    || Array.from(value).length > maximum
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function frame(hash: ReturnType<typeof createHash>, value: string) {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.length);
  hash.update(length);
  hash.update(bytes);
}

export function createNotificationDeliveryIdentity(input: Readonly<{
  eventId: string;
  channel: "SMTP";
  stableRecipientId: string;
}>) {
  if (input.channel !== "SMTP") {
    throw new TypeError("Notification delivery channel is invalid.");
  }
  const hash = createHash("sha256");
  for (const value of [
    "reserbase.notification.delivery.v1",
    bounded(input.eventId, "Notification event identifier", 64),
    input.channel,
    bounded(
      input.stableRecipientId,
      "Notification stable recipient identifier",
      128,
    ),
  ]) frame(hash, value);
  const deliveryId = hash.digest("hex");
  return Object.freeze({
    deliveryId,
    messageId: `<${deliveryId}@delivery.reserbase.invalid>`,
  });
}
