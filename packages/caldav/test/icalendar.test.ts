import ICAL from "ical.js";
import { describe, expect, test } from "vitest";

import {
  createBookingCalendarObject,
  reviseBookingCalendarObject,
  serializeBookingCalendar,
} from "../src/index.js";

const createdInstant = "2026-07-23T00:00:00.000Z";
const updatedInstant = "2026-07-23T01:00:00.000Z";

function standalone(overrides: Readonly<Record<string, unknown>> = {}) {
  return createBookingCalendarObject({
    bookingId: "booking-1",
    createdInstant,
    end: {
      kind: "UTC",
      instant: "2026-08-01T10:30:00.000Z",
    },
    organizationId: "organization-1",
    sequence: 0,
    start: {
      kind: "UTC",
      instant: "2026-08-01T09:30:00.000Z",
    },
    status: "CONFIRMED",
    summary: "Consultation",
    uid: "booking-1@calendar.example.test",
    updatedInstant,
    ...overrides,
  });
}

function unfold(value: string) {
  return value.replace(/\r\n[ \t]/gu, "");
}

function validateCalendarSyntax(value: string) {
  expect(value.replaceAll("\r\n", "")).not.toContain("\n");
  const physicalLines = value.slice(0, -2).split("\r\n");
  for (const line of physicalLines) {
    expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
  }
  const contentLines = unfold(value).slice(0, -2).split("\r\n");
  const components: string[] = [];
  for (const line of contentLines) {
    expect(line).toMatch(/^[A-Z0-9-]+(?:;[^:]*)?:/u);
    const begin = /^BEGIN:([A-Z-]+)$/u.exec(line);
    if (begin?.[1] !== undefined) components.push(begin[1]);
    const end = /^END:([A-Z-]+)$/u.exec(line);
    if (end?.[1] !== undefined) {
      expect(components.pop()).toBe(end[1]);
    }
  }
  expect(components).toEqual([]);
  expect(contentLines[0]).toBe("BEGIN:VCALENDAR");
  expect(contentLines.at(-1)).toBe("END:VCALENDAR");
}

describe("booking iCalendar projection", () => {
  test("serializes stable UTC identifiers and deterministic revisions", () => {
    const original = standalone();
    const revised = reviseBookingCalendarObject(original, {
      end: {
        kind: "UTC",
        instant: "2026-08-01T11:30:00.000Z",
      },
      start: {
        kind: "UTC",
        instant: "2026-08-01T10:30:00.000Z",
      },
      updatedInstant: "2026-07-24T01:00:00.000Z",
    });

    expect(revised.uid).toBe(original.uid);
    expect(revised.bookingId).toBe(original.bookingId);
    expect(revised.sequence).toBe(1);
    expect(Object.isFrozen(revised)).toBe(true);

    expect(serializeBookingCalendar({
      name: "Calendar resource", objects: [original], representation: "CALDAV_OBJECT",
    })).not.toContain("METHOD:");
    const originalCalendar = serializeBookingCalendar({
      name: "My bookings",
      objects: [original],
    });
    const revisedCalendar = serializeBookingCalendar({
      name: "My bookings",
      objects: [revised],
    });
    expect(originalCalendar).toBe(serializeBookingCalendar({
      name: "My bookings",
      objects: [original],
    }));
    validateCalendarSyntax(originalCalendar);
    validateCalendarSyntax(revisedCalendar);
    expect(originalCalendar).toContain("\r\n");
    expect(originalCalendar.endsWith("\r\n")).toBe(true);
    expect(originalCalendar).toContain(
      "UID:booking-1@calendar.example.test\r\n",
    );
    expect(originalCalendar).toContain("SEQUENCE:0\r\n");
    expect(revisedCalendar).toContain("SEQUENCE:1\r\n");
    expect(originalCalendar).toContain("DTSTART:20260801T093000Z\r\n");
    expect(originalCalendar).toContain("DTEND:20260801T103000Z\r\n");
    expect(revisedCalendar).toContain("DTSTART:20260801T103000Z\r\n");
  });

  test("emits local timezone components without changing stored UTC truth", () => {
    const calendar = serializeBookingCalendar({
      name: "Europe bookings",
      objects: [standalone({
        end: {
          kind: "LOCAL",
          instant: "2026-10-25T09:30:00.000Z",
          timeZone: "Europe/Berlin",
        },
        start: {
          kind: "LOCAL",
          instant: "2026-10-25T08:30:00.000Z",
          timeZone: "Europe/Berlin",
        },
      })],
    });

    expect(calendar).toContain("BEGIN:VTIMEZONE\r\n");
    expect(calendar).toContain("TZID:Europe/Berlin\r\n");
    expect(calendar).toContain(
      "DTSTART;TZID=Europe/Berlin:20261025T093000\r\n",
    );
    expect(calendar).toContain(
      "DTEND;TZID=Europe/Berlin:20261025T103000\r\n",
    );
    expect(calendar).not.toContain("X-RESERBASE-METADATA");
  });

  test("maps cancellations and bounded attendees without leaking metadata", () => {
    const calendar = serializeBookingCalendar({
      name: "Cancelled bookings",
      objects: [standalone({
        attendees: [{
          commonName: "Alex, Customer",
          participationStatus: "ACCEPTED",
          role: "REQ-PARTICIPANT",
          uri: "urn:reserbase:principal:customer-1",
        }],
        description: "Bring forms; arrive early\nUse side entrance.",
        status: "CANCELLED",
      })],
    });
    const unfolded = unfold(calendar);
    validateCalendarSyntax(calendar);
    const parsed = new ICAL.Component(ICAL.parse(calendar));

    expect(unfolded).toContain("STATUS:CANCELLED\r\n");
    expect(parsed.name).toBe("vcalendar");
    expect(parsed.getAllSubcomponents("vevent")).toHaveLength(1);
    expect(unfolded).toContain(
      "ATTENDEE;CN=\"Alex, Customer\";PARTSTAT=ACCEPTED;"
        + "ROLE=REQ-PARTICIPANT:urn:reserbase:principal:customer-1\r\n",
    );
    expect(unfolded).toContain(
      "DESCRIPTION:Bring forms\\; arrive early\\nUse side entrance.\r\n",
    );
    expect(unfolded).not.toContain("password");
  });

  test("serializes finite recurrence, exclusions, and occurrence overrides", () => {
    const master = standalone({
      bookingId: "series-booking-1",
      bookingSeriesId: "series-1",
      end: {
        kind: "LOCAL",
        instant: "2026-09-07T01:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
      exclusions: [{
        kind: "LOCAL",
        instant: "2026-09-21T00:00:00.000Z",
        timeZone: "Asia/Seoul",
      }],
      recurrence: {
        boundary: { count: 4, kind: "COUNT" },
        byWeekday: [1],
        frequency: "WEEKLY",
        interval: 1,
      },
      start: {
        kind: "LOCAL",
        instant: "2026-09-07T00:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
      uid: "series-1@calendar.example.test",
    });
    const override = createBookingCalendarObject({
      ...master,
      bookingId: "series-booking-2",
      end: {
        kind: "LOCAL",
        instant: "2026-09-14T03:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
      exclusions: [],
      recurrence: undefined,
      recurrenceId: {
        kind: "LOCAL",
        instant: "2026-09-14T00:00:00.000Z",
        range: "THIS_AND_FUTURE",
        timeZone: "Asia/Seoul",
      },
      sequence: 2,
      start: {
        kind: "LOCAL",
        instant: "2026-09-14T02:00:00.000Z",
        timeZone: "Asia/Seoul",
      },
    });
    const calendar = serializeBookingCalendar({
      name: "Academy",
      objects: [master, override],
    });
    const unfolded = unfold(calendar);
    const parsed = new ICAL.Component(ICAL.parse(calendar));

    expect(unfolded).toContain("RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=MO\r\n");
    expect(parsed.getAllSubcomponents("vevent")).toHaveLength(2);
    expect(parsed.getFirstSubcomponent("vevent")?.getFirstPropertyValue("uid"))
      .toBe("series-1@calendar.example.test");
    expect(unfolded).toContain(
      "EXDATE;TZID=Asia/Seoul:20260921T090000\r\n",
    );
    expect(unfolded).toContain(
      "RECURRENCE-ID;TZID=Asia/Seoul;RANGE=THISANDFUTURE:"
        + "20260914T090000\r\n",
    );
    expect(unfolded.match(/UID:series-1@calendar\.example\.test\r\n/gu))
      .toHaveLength(2);

    const untilCalendar = serializeBookingCalendar({
      name: "Finite until",
      objects: [standalone({
        bookingId: "until-booking",
        bookingSeriesId: "until-series",
        end: {
          kind: "LOCAL",
          instant: "2026-09-07T01:00:00.000Z",
          timeZone: "Asia/Seoul",
        },
        recurrence: {
          boundary: {
            kind: "UNTIL",
            until: {
              kind: "UTC",
              instant: "2026-10-01T00:00:00.000Z",
            },
          },
          byWeekday: [1],
          frequency: "WEEKLY",
          interval: 2,
        },
        start: {
          kind: "LOCAL",
          instant: "2026-09-07T00:00:00.000Z",
          timeZone: "Asia/Seoul",
        },
        uid: "until-series@calendar.example.test",
      })],
    });
    expect(unfold(untilCalendar)).toContain(
      "RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261001T000000Z;BYDAY=MO\r\n",
    );
  });

  test("folds content lines at 75 UTF-8 octets without splitting characters", () => {
    const calendar = serializeBookingCalendar({
      name: "Long summaries",
      objects: [standalone({
        summary: "상담🙂".repeat(40),
      })],
    });

    for (const line of calendar.split("\r\n")) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    }
    expect(unfold(calendar)).toContain(`SUMMARY:${"상담🙂".repeat(40)}\r\n`);
  });

  test("rejects non-booking records and unbounded recurrence", () => {
    expect(() => standalone({ bookingId: "" }))
      .toThrow("Booking identifier");
    expect(() => standalone({ status: "REJECTED" }))
      .toThrow("calendar status");
    expect(() => standalone({
      recurrence: {
        byWeekday: [1],
        frequency: "WEEKLY",
        interval: 1,
      },
    })).toThrow("finite boundary");
    expect(() => standalone({
      bookingSeriesId: "series-1",
      end: {
        kind: "LOCAL",
        instant: "2026-08-01T10:30:00.000Z",
        timeZone: "UTC",
      },
      recurrence: {
        boundary: {
          kind: "UNTIL",
          until: {
            kind: "LOCAL",
            instant: "2026-09-01T00:00:00.000Z",
            timeZone: "UTC",
          },
        },
        byWeekday: [1],
        frequency: "WEEKLY",
        interval: 1,
      },
      start: {
        kind: "LOCAL",
        instant: "2026-08-01T09:30:00.000Z",
        timeZone: "UTC",
      },
    })).toThrow("boundary");
    expect(() => standalone({
      end: {
        kind: "UTC",
        instant: "2026-08-01T09:00:00.000Z",
      },
    })).toThrow("end");
    const booking = standalone();
    expect(() => serializeBookingCalendar({
      name: "Duplicate",
      objects: [booking, booking],
    })).toThrow("duplicate");
    expect(() => serializeBookingCalendar({
      name: "Forged",
      objects: [{ ...booking }],
    })).toThrow("booking projection");
  });
});
