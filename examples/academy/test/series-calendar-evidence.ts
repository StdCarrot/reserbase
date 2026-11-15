import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";

import { academyCatalog } from "../src/catalog.js";

const { organizationId } = academyCatalog;
const principalId = "customer";
const collection = `/reserbase/dav/calendars/${principalId}/bookings/`;

function seriesIdentity(bookingSeriesId: string) {
  const digest = createHash("sha256")
    .update(organizationId + "\0" + bookingSeriesId)
    .digest("base64url");
  return {
    href: `${collection}reserbase-series-${digest}.ics`,
    uid: `${digest}@reserbase`,
  };
}

export function academySeriesCalendar(origin: string, applicationPassword: string) {
  const authorization = `Basic ${Buffer.from(
    `${organizationId}/${principalId}:${applicationPassword}`,
  ).toString("base64")}`;
  const fetchCalendar = (href: string, options?: RequestInit) => fetch(`${origin}${href}`, {
    ...options,
    headers: { authorization, ...options?.headers },
  });

  async function get(bookingSeriesId: string) {
    const identity = seriesIdentity(bookingSeriesId);
    const response = await fetchCalendar(identity.href);
    assert.equal(response.status, 200, "The live CalDAV host did not serve the series projection");
    const content = await response.text();
    const etag = response.headers.get("etag");
    const sequence = Number(/^SEQUENCE:(\d+)/mu.exec(content)?.[1]);
    assert(etag);
    assert(Number.isSafeInteger(sequence));
    assert(content.includes(`UID:${identity.uid}`));
    assert(content.includes("RRULE:FREQ=WEEKLY"));
    return { ...identity, etag, sequence, content };
  }

  async function report(bookingSeriesIds: readonly string[]) {
    const identities = bookingSeriesIds.map(seriesIdentity);
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  ${identities.map(({ href }) => `<D:href>${href}</D:href>`).join("")}
</C:calendar-multiget>`;
    const response = await fetchCalendar(collection, {
      method: "REPORT",
      headers: { "content-type": "application/xml; charset=utf-8", depth: "1" },
      body,
    });
    assert.equal(response.status, 207);
    const result = await response.text();
    for (const { href, uid } of identities) {
      assert(result.includes(href));
      assert(result.includes(`UID:${uid}`));
    }
  }

  async function rejectWrite(bookingSeriesId: string) {
    const unchanged = await get(bookingSeriesId);
    const response = await fetchCalendar(unchanged.href, {
      method: "PUT",
      headers: { "content-type": "text/calendar; charset=utf-8", "if-match": unchanged.etag },
      body: unchanged.content,
    });
    assert(response.status >= 400 && response.status < 500, "A CalDAV PUT changed a projected REST series");
    await response.body?.cancel();
    assert.deepEqual(await get(bookingSeriesId), unchanged);
  }

  return { get, report, rejectWrite };
}
