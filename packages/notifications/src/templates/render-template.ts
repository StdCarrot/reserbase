import {
  requireNotificationTemplate,
  type NotificationRenderedSnapshot,
} from "@reserbase/core";

const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9_.-]{0,63})\}\}/gu;

function placeholders(source: string) {
  const keys = new Set<string>();
  for (const match of source.matchAll(PLACEHOLDER)) keys.add(match[1]!);
  if (source.replaceAll(PLACEHOLDER, "").includes("{{")
    || source.replaceAll(PLACEHOLDER, "").includes("}}")) {
    throw new TypeError("Notification template contains an invalid placeholder.");
  }
  return keys;
}

function htmlEscape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function interpolate(
  source: string,
  values: Readonly<Record<string, string>>,
  escape: boolean,
) {
  return source.replaceAll(PLACEHOLDER, (_match, key: string) => (
    escape ? htmlEscape(values[key]!) : values[key]!
  ));
}

export function renderNotificationTemplate(
  suppliedTemplate: unknown,
  suppliedValues: Readonly<Record<string, string>>,
): NotificationRenderedSnapshot {
  const template = requireNotificationTemplate(suppliedTemplate);
  if (
    typeof suppliedValues !== "object"
    || suppliedValues === null
    || Array.isArray(suppliedValues)
    || Object.getPrototypeOf(suppliedValues) !== Object.prototype
  ) {
    throw new TypeError("Notification rendering values are invalid.");
  }
  const required = new Set([
    ...placeholders(template.subject),
    ...placeholders(template.text),
    ...(template.html === null ? [] : placeholders(template.html)),
  ]);
  const suppliedKeys = Object.keys(suppliedValues);
  for (const key of required) {
    if (typeof suppliedValues[key] !== "string") {
      throw new TypeError(`Notification rendering value ${key} is missing.`);
    }
  }
  for (const key of suppliedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(suppliedValues, key);
    if (
      descriptor === undefined
      || !("value" in descriptor)
      || typeof descriptor.value !== "string"
      || !required.has(key)
    ) {
      throw new TypeError(`Notification rendering value ${key} is unexpected.`);
    }
  }
  const subject = interpolate(template.subject, suppliedValues, false);
  const text = interpolate(template.text, suppliedValues, false);
  const html = template.html === null
    ? null
    : interpolate(template.html, suppliedValues, true);
  if (subject.trim().length === 0) {
    throw new TypeError("Rendered notification subject is empty.");
  }
  if (/\r|\n/u.test(subject)) {
    throw new TypeError("Notification subject contains a header separator.");
  }
  if (Buffer.byteLength(subject, "utf8") > 255) {
    throw new TypeError("Rendered notification subject exceeds its bound.");
  }
  if (text.trim().length === 0) {
    throw new TypeError("Rendered notification text is empty.");
  }
  if (Buffer.byteLength(text, "utf8") > 16_384) {
    throw new TypeError("Rendered notification text exceeds its bound.");
  }
  if (html !== null) {
    if (html.trim().length === 0) {
      throw new TypeError("Rendered notification HTML is empty.");
    }
    if (Buffer.byteLength(html, "utf8") > 32_768) {
      throw new TypeError("Rendered notification HTML exceeds its bound.");
    }
  }
  return Object.freeze({ subject, text, html });
}
