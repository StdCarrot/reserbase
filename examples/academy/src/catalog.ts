export const academyCatalog = {
  organizationId: "organization-a",
  defaultLocale: "ja",
  otherOrganizationId: "organization-b",
  scopeNodeId: "academy",
  offeringId: "math-offering",
  scienceOfferingId: "science-offering",
  labOfferingId: "math-lab-offering",
  labRoomRequirementId: "mathematics-lab-room-required",
  originalLabRoomId: "laboratory-a",
  replacementLabRoomId: "laboratory-b",
  otherOfferingId: "other-offering",
  classroomId: "classroom",
  instructorId: "instructor",
} as const;

export function academyDates(now: Date) {
  const first = new Date(now);
  first.setUTCHours(0, 0, 0, 0);
  first.setUTCDate(first.getUTCDate() + ((8 - first.getUTCDay()) % 7 || 7) + 7);
  return Array.from({ length: 10 }, (_, weeks) => {
    const date = new Date(first);
    date.setUTCDate(first.getUTCDate() + weeks * 7);
    return date.toISOString().slice(0, 10);
  });
}

export function academyOccurrenceId(index: number) {
  return `math-occurrence-${index + 1}`;
}

export function academyStart(date: string) {
  return `${date}T10:00:00.000Z`;
}

export function academyEnd(date: string) {
  return `${date}T11:00:00.000Z`;
}

export function academyRecurrenceId(date: string) {
  const local = `${date.replaceAll("-", "")}T100000`;
  return `${local}[UTC]/${local}Z`;
}
