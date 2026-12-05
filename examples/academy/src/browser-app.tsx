"use client";

import {
  createBrowserSessionObserver, customerBrowserFetch, customerRequestHeaders, submitCustomerIntent,
} from "@reserbase/example-shared/browser-session";
import { ReserbaseApiError, createReserbaseClient, type CoreOperationId, type OperationInput } from "@reserbase/sdk";
import { useRef, useState, useSyncExternalStore, type FormEvent } from "react";

import { academyCatalog } from "./catalog.js";

import { academyMessages } from "./locale.js";

const API_PATH = "/api/reserbase/v1";
const RECEIPT_FIELDS = [
  "bookingId", "bookingSeriesId", "occurrenceId", "waitlistEntryId", "startInstant", "status", "state",
] as const;

function receipt(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("The enrollment receipt is invalid.");
  }
  const data = value as Record<string, unknown>;
  const fields = Object.fromEntries(RECEIPT_FIELDS.flatMap((name) => (
    typeof data[name] === "string" ? [[name, data[name]]] : []
  )));
  if (Object.keys(fields).length === 0) throw new TypeError("The enrollment receipt is empty.");
  return JSON.stringify(fields);
}

export function AcademyBrowserApp({ language }: { readonly language: string }) {
  const [observer] = useState(() => createBrowserSessionObserver(API_PATH));
  const { generation, checking } = useSyncExternalStore(observer.subscribe, observer.getSnapshot, observer.getServerSnapshot);
  const { locale, labels } = academyMessages(language);
  return <>
    {checking && <main lang={locale} aria-busy="true"><h1>{labels.title}</h1></main>}
    {generation !== undefined && <div hidden={checking}>
      <AcademyEnrollmentView key={generation} language={language} sessionGeneration={generation} />
    </div>}
  </>;
}

function AcademyEnrollmentView({ language, sessionGeneration }: {
  readonly language: string;
  readonly sessionGeneration: string;
}) {
  const { locale, labels } = academyMessages(language);
  const [result, setResult] = useState("");
  const [busy, setBusy] = useState(false);
  const attempts = useRef(new Map<string, string>());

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
    const client = createReserbaseClient({
      baseUrl: window.location.origin + API_PATH,
      credentials: "same-origin",
      headers: { ...customerRequestHeaders(sessionGeneration), "accept-language": locale },
      fetch: customerBrowserFetch,
    });
    const send = (operationId: CoreOperationId, input: OperationInput) => (
      submitCustomerIntent(attempts.current, [operationId, input], async (idempotencyKey) => {
        const value = await client.invoke(operationId, {
          ...input, organizationId: academyCatalog.organizationId, idempotencyKey,
        });
        return operationId === "occurrence.deactivate" ? labels.closed : receipt(value);
      })
    );
    const resources = { participantIds: [], resourceSelections: [] };
    setResult("");
    setBusy(true);
    try {
      let value: string;
      switch (operation) {
        case "book":
          value = await send("booking.create", {
            body: {
              serviceOfferingId,
              requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId },
              partySize: quantity,
              ...resources,
            },
          });
          break;
        case "series":
          value = await send("bookingSeries.create", {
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
          value = await send("occurrence.deactivate", { path: { occurrenceId } });
          break;
        case "move":
          value = await send("occurrence.update", {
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
          value = await send("booking.reschedule", {
            path: { bookingId: field("booking") },
            body: { requestedTime: { kind: "FIXED_OCCURRENCE", occurrenceId }, resourceSelections: [] },
          });
          break;
        case "join":
          value = await send("waitlist.join", {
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
          value = await send("booking.cancel", {
            path: { bookingId: field("booking") },
            body: { reason: null },
          });
          break;
        case "edit":
          value = await send("bookingSeries.editOccurrence", {
            path: { bookingSeriesId },
            body: {
              selectedRecurrenceId: field("recurrence"),
              replacement: { kind: "FIXED_OCCURRENCE", occurrenceId },
              resourceSelections: [],
            },
          });
          break;
        case "forward":
          value = await send("bookingSeries.splitForward", {
            path: { bookingSeriesId },
            body: { selectedRecurrenceId: field("recurrence") },
          });
          break;
        case "whole":
          value = await send("bookingSeries.editWhole", {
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
      setResult(value);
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
        <button disabled={busy} type="submit">{labels.apply}</button>
      </form>
      <output data-result="academy" aria-live="polite">{result}</output>
    </main>
  );
}
