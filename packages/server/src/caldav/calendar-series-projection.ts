import { createHash } from "node:crypto";

import {
  createBookingCalendarObject,
  serializeBookingCalendar,
  type BookingCalendarSourceStatus,
  type CalendarDateTime,
} from "@reserbase/caldav";
import {
  createTypeOrmCalendarRepository,
  readTypeOrmCalendarSeriesProjection,
} from "@reserbase/typeorm";
import type { DataSource, EntityManager } from "typeorm";

type StoredProjection = NonNullable<Awaited<ReturnType<typeof readTypeOrmCalendarSeriesProjection>>>;

function hash(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

const seriesFilename = /^reserbase-series-[A-Za-z0-9_-]{43}\.ics$/u;

export function isSeriesCalendarProjectionHref(href: string): boolean {
  const encodedFilename = href.slice(href.lastIndexOf("/") + 1);
  return seriesFilename.test(decodeURIComponent(encodedFilename));
}

function recurrenceInstant(recurrenceId: string) {
  const match = /\/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(recurrenceId);
  if (match === null) throw new TypeError("Stored recurrence identifier is invalid.");
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
}

function calendarStatus(status: StoredProjection["members"][number]["status"]): BookingCalendarSourceStatus {
  return status === "REJECTED" || status === "EXPIRED" ? "CANCELLED" : status;
}

function projectCalendar(
  { series, members, overrides, excludedMembers }: StoredProjection,
  uid: string,
  sequence: number,
  updatedAt: Date,
) {
  const first = members[0]!;
  const boundary = recurrenceInstant(series.lastRecurrenceId);
  const duration = series.durationMinutes * 60_000;
  const originalStart = recurrenceInstant(series.firstRecurrenceId);
  const toLocal = (instant: string): CalendarDateTime => series.timeZone === "UTC"
    ? { kind: "UTC", instant }
    : { kind: "LOCAL", instant, timeZone: series.timeZone };
  const exclusions = new Set<string>(JSON.parse(series.exclusions) as string[]);
  for (const override of overrides) {
    if (override.kind === "EXCLUSION") exclusions.add(override.recurrenceId);
  }
  for (const { recurrenceId } of excludedMembers) {
    if (recurrenceId !== null) exclusions.add(recurrenceId);
  }
  const storedRule = JSON.parse(series.recurrenceRule) as {
    byWeekday: readonly number[];
    intervalWeeks: number;
  };
  const shared = {
    organizationId: series.organizationId,
    bookingSeriesId: series.bookingSeriesId,
    createdInstant: series.createdAt.toISOString(),
    updatedInstant: updatedAt.toISOString(),
    sequence,
    summary: "Reservation",
    uid,
  };
  const master = createBookingCalendarObject({
    ...shared,
    bookingId: first.bookingId,
    status: calendarStatus(first.status),
    start: toLocal(originalStart),
    end: toLocal(new Date(Date.parse(originalStart) + duration).toISOString()),
    recurrence: {
      byWeekday: storedRule.byWeekday,
      frequency: "WEEKLY",
      interval: storedRule.intervalWeeks,
      boundary: { kind: "UNTIL", until: { kind: "UTC", instant: boundary } },
    },
    exclusions: [...exclusions].map((recurrenceId) => toLocal(recurrenceInstant(recurrenceId))),
  });
  const exceptions = members.flatMap((booking) => {
    if (booking.recurrenceId === null) throw new TypeError("Stored series member has no recurrence identifier.");
    const original = recurrenceInstant(booking.recurrenceId);
    const start = booking.startAt.toISOString();
    const end = booking.endAt.toISOString();
    if (original === start && booking.endAt.getTime() - booking.startAt.getTime() === duration
      && booking.status === first.status) {
      return [];
    }
    return [createBookingCalendarObject({
      ...shared,
      bookingId: booking.bookingId,
      status: calendarStatus(booking.status),
      start: toLocal(start),
      end: toLocal(end),
      recurrenceId: toLocal(original),
    })];
  });
  return serializeBookingCalendar({ name: "Bookings", objects: [master, ...exceptions], representation: "CALDAV_OBJECT" });
}

export async function projectBookingSeriesCalendar(input: Readonly<{
  dataSource: DataSource;
  manager: EntityManager;
  organizationId: string;
  bookingSeriesIds: ReadonlySet<string>;
  basePath: string;
}>) {
  const store = createTypeOrmCalendarRepository(input.dataSource, input.manager);
  for (const bookingSeriesId of input.bookingSeriesIds) {
    const initial = await readTypeOrmCalendarSeriesProjection(input.dataSource, input.manager, {
      organizationId: input.organizationId,
      bookingSeriesId,
    });
    if (initial === null) throw new TypeError("Stored booking series is missing.");
    const digest = hash(`${input.organizationId}\0${bookingSeriesId}`);
    const uid = `${digest}@reserbase`;
    const principalId = initial.series.createdByPrincipalId;
    const href = `${input.basePath}/calendars/${encodeURIComponent(principalId)}/bookings/reserbase-series-${digest}.ics`;
    const identity = { href, organizationId: input.organizationId, principalId };
    const existing = await store.get(identity);
    // Capture the compare-and-set version before reading the calendar's facts.
    // A concurrent committed projection must never be overwritten by an older read.
    const projection = await readTypeOrmCalendarSeriesProjection(input.dataSource, input.manager, {
      organizationId: input.organizationId,
      bookingSeriesId,
    });
    if (projection === null) throw new TypeError("Stored booking series is missing.");
    if (projection.members.length === 0) {
      if (existing !== undefined && !await store.delete({ ...identity, expectedEtag: existing.etag })) {
        throw new TypeError("Stored calendar projection changed while updating the series.");
      }
      continue;
    }
    if (existing !== undefined && projectCalendar(projection, uid, existing.sequence, existing.updatedAt) === existing.content) {
      continue;
    }
    const sequence = existing === undefined ? 0 : existing.sequence + 1;
    const updatedAt = new Date(Math.max(
      projection.series.updatedAt.getTime(),
      ...projection.members.map((member) => member.updatedAt.getTime()),
      ...projection.excludedMembers.map((member) => member.updatedAt.getTime()),
    ));
    const content = projectCalendar(projection, uid, sequence, updatedAt);
    if (await store.put({
      expectedEtag: existing?.etag ?? null,
      object: {
        ...identity,
        bookingId: projection.members[0]!.bookingId,
        content,
        etag: `"${hash(content)}"`,
        sequence,
        uid,
        updatedAt,
      },
    }) === undefined) {
      throw new TypeError("Stored calendar projection changed while updating the series.");
    }
  }
}
