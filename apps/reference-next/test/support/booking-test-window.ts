export function createReferenceBookingTestWindow(reference = new Date()) {
  if (!(reference instanceof Date) || !Number.isFinite(reference.getTime())) {
    throw new TypeError("Booking test reference must be a valid date.");
  }
  const date = new Date(reference.getTime());
  date.setUTCDate(date.getUTCDate() + 7);
  date.setUTCHours(9, 0, 0, 0);
  if (!Number.isFinite(date.getTime())
    || date.getUTCFullYear() < 1000
    || date.getUTCFullYear() > 9999) {
    throw new RangeError("Booking test window exceeds supported instants.");
  }
  const localDate = date.toISOString().slice(0, 10);
  return Object.freeze({
    localDate,
    startInstant: `${localDate}T09:00:00.000Z`,
    endInstant: `${localDate}T10:00:00.000Z`,
    rescheduledStartInstant: `${localDate}T11:00:00.000Z`,
    rescheduledEndInstant: `${localDate}T12:00:00.000Z`,
  });
}

export function calendarInstant(instant: string) {
  const date = new Date(instant);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/u.test(instant)
    || !Number.isFinite(date.getTime())
    || date.toISOString() !== instant) {
    throw new TypeError("Calendar test instant must be canonical UTC.");
  }
  return instant.replaceAll("-", "").replaceAll(":", "").replace(".000", "");
}
