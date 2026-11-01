import { expect, test } from "vitest";

import {
  calendarInstant,
  createReferenceBookingTestWindow,
} from "./support/booking-test-window.js";

test.each([
  ["2026-10-07T23:59:59.000Z", "2026-10-14"],
  ["2030-12-31T23:59:59.000Z", "2031-01-07"],
  ["2028-02-28T23:59:59.000Z", "2028-03-06"],
  ["2028-02-22T23:59:59.000Z", "2028-02-29"],
])("creates a future UTC booking window from %s", (reference, localDate) => {
  const window = createReferenceBookingTestWindow(new Date(reference));
  expect(window).toEqual({
    localDate,
    startInstant: `${localDate}T09:00:00.000Z`,
    endInstant: `${localDate}T10:00:00.000Z`,
    rescheduledStartInstant: `${localDate}T11:00:00.000Z`,
    rescheduledEndInstant: `${localDate}T12:00:00.000Z`,
  });
  expect(Date.parse(window.startInstant)).toBeGreaterThan(Date.parse(reference));
  expect(Object.isFrozen(window)).toBe(true);
  expect(calendarInstant(window.startInstant))
    .toBe(`${localDate.replaceAll("-", "")}T090000Z`);
  expect(calendarInstant(window.rescheduledEndInstant))
    .toBe(`${localDate.replaceAll("-", "")}T120000Z`);
});

test("rejects an invalid reference date", () => {
  expect(() => createReferenceBookingTestWindow(new Date(NaN))).toThrow(TypeError);
});

test.each(["0999-01-01T00:00:00.000Z", "9999-12-25T00:00:00.000Z"])(
  "rejects a window outside supported instants from %s",
  (reference) => {
    expect(() => createReferenceBookingTestWindow(new Date(reference)))
      .toThrow(RangeError);
  },
);

test.each([
  "not-an-instant",
  "2026-10-14T09:00:00Z",
  "2026-10-14T09:00:00.001Z",
  "2026-10-14T09:00:00.000+00:00",
  "2028-02-30T09:00:00.000Z",
  "+010000-01-01T09:00:00.000Z",
])("rejects a noncanonical calendar instant %s", (instant) => {
  expect(() => calendarInstant(instant)).toThrow(TypeError);
});
