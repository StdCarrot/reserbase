"use client";

import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useEffect, useState, type FormEvent } from "react";

import { academyCatalog } from "./catalog.js";

import { academyMessages } from "./locale.js";

function csrfHeader(): Readonly<Record<string, string>> {
  const cookie = document.cookie.split("; ").find((entry) => (
    entry.startsWith("__Host-reserbase.csrf=")
  ));
  return cookie === undefined ? {} : { "x-csrf-token": cookie.slice(cookie.indexOf("=") + 1) };
}

export function AcademyBrowserApp({ language }: { readonly language: string }) {
  const { locale, labels } = academyMessages(language);
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => { setReady(true); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const field = (fieldName: string) => String(input.get(fieldName) ?? "");
    const operation = field("operation");
    const serviceOfferingId = field("offering");
    const occurrenceId = field("occurrence");
    const bookingSeriesId = field("series");
    const date = field("date");
    const quantity = Number(field("quantity"));
    const occurrenceIds = occurrenceId.split(",").map((value) => value.trim());
    const request = {
      organizationId: academyCatalog.organizationId,
      idempotencyKey: crypto.randomUUID(),
    };
    const client = createReserbaseClient({
      baseUrl: `${window.location.origin}/api/reserbase/v1`,
      headers: { ...csrfHeader(), "accept-language": locale },
    });
    const resources = { participantIds: [], resourceSelections: [] };
    setResult("");
    setBusy(true);
    try {
      let value: unknown;
      switch (operation) {
        case "book":
          value = await client.bookingCreate({
            ...request,
            body: {
              serviceOfferingId,
              requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
              partySize: quantity,
              ...resources,
            },
          });
          break;
        case "series":
          value = await client.bookingSeriesCreate({
            ...request,
            body: {
              serviceOfferingId,
              firstLocalDate: date,
              localStartTime: "10:00",
              timeZone: "UTC",
              durationMinutes: 60,
              recurrence: {
                frequency: "WEEKLY", intervalWeeks: 1, byWeekday: [1],
                boundary: { kind: "COUNT", count: occurrenceIds.length },
              },
              exclusionRecurrenceIds: [],
              occurrenceIds,
              partySize: quantity,
              ...resources,
            },
          });
          break;
        case "close":
          await client.occurrenceDeactivate({ ...request, path: { occurrenceId } });
          setResult(labels.closed);
          return;
          break;
        case "move":
          value = await client.occurrenceUpdate({
            ...request,
            path: { occurrenceId },
            body: {
              serviceOfferingId,
              scopeNodeId: academyCatalog.scopeNodeId,
              startInstant: `${date}T10:00:00.000Z`,
              endInstant: `${date}T11:00:00.000Z`,
              timeZone: "UTC",
              capacityState: "FINITE",
              capacity: 2,
            },
          });
          break;
        case "reschedule":
          value = await client.bookingReschedule({
            ...request,
            path: { bookingId: field("booking") },
            body: { requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId }, resourceSelections: [] },
          });
          break;
        case "join":
          value = await client.waitlistJoin({
            ...request,
            body: {
              target: {
                kind: "FIXED_OCCURRENCE", occurrenceId, serviceOfferingId,
                scopeNodeId: academyCatalog.scopeNodeId,
                bookingSeriesId: null, recurrenceId: null, capacityState: "FINITE",
              },
              quantity,
              promotionPolicy: "FIFO_HOLD",
            },
          });
          break;
        case "cancel":
          value = await client.bookingCancel({
            ...request,
            path: { bookingId: field("booking") },
            body: { reason: null },
          });
          break;
        case "edit":
          value = await client.bookingSeriesEditOccurrence({
            ...request,
            path: { bookingSeriesId },
            body: {
              selectedRecurrenceId: field("recurrence"),
              replacement: { kind: "FIXED_OCCURRENCE", occurrenceId },
              resourceSelections: [],
            },
          });
          break;
        case "forward":
          value = await client.bookingSeriesSplitForward({
            ...request,
            path: { bookingSeriesId },
            body: { selectedRecurrenceId: field("recurrence") },
          });
          break;
        case "whole":
          value = await client.bookingSeriesEditWhole({
            ...request,
            path: { bookingSeriesId },
            body: {
              durationMinutes: quantity,
              resourceSelections: field("resource") === "" ? [] : [{
                requirementId: academyCatalog.labRoomRequirementId,
                targetKind: "RESOURCE",
                targetId: field("resource"),
              }],
            },
          });
          break;
        default:
          throw new Error("Unknown Academy action");
      }
      setResult(JSON.stringify(value));
    } catch (error) {
      setResult(error instanceof ReserbaseApiError ? error.code : "UNEXPECTED_ERROR");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main lang={locale} style={{ maxWidth: "42rem", margin: "2rem auto", fontFamily: "system-ui" }}>
      <h1>{labels.title}</h1>
      <h2>{labels.schedule}</h2>
      <form onSubmit={(event) => void submit(event)}>
        <label>
          {labels.action}
          <select name="operation">
            <option value="book">{labels.book}</option>
            <option value="series">{labels.series}</option>
            <option value="close">{labels.close}</option>
            <option value="move">{labels.move}</option>
            <option value="reschedule">{labels.reschedule}</option>
            <option value="join">{labels.join}</option>
            <option value="cancel">{labels.cancel}</option>
            <option value="edit">{labels.edit}</option>
            <option value="forward">{labels.forward}</option>
            <option value="whole">{labels.whole}</option>
          </select>
        </label>
        <label>{labels.subject} <input name="offering" defaultValue={academyCatalog.offeringId} /></label>
        <label>{labels.occurrence} <input name="occurrence" /></label>
        <label>{labels.date} <input name="date" type="date" /></label>
        <label>{labels.quantity} <input name="quantity" type="number" min={1} defaultValue={1} /></label>
        <label>{labels.booking} <input name="booking" /></label>
        <label>{labels.seriesId} <input name="series" /></label>
        <label>{labels.recurrence} <input name="recurrence" /></label>
        <label>{labels.room} <input name="resource" /></label>
        <button disabled={busy || !ready} type="submit">{labels.apply}</button>
      </form>
      <output data-result="academy" aria-live="polite">{result}</output>
    </main>
  );
}
