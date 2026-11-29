"use client";

import { createAdminTranslator } from "@reserbase/admin";
import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useRef, useState } from "react";

import {
  eligibleStylistId, offeringId, organizationId, requirementId, salonDate, type SalonMode,
} from "./catalog.js";

type CustomerMode = SalonMode;
type BookingReceipt = Readonly<{ bookingId: string; status: string }>;
type BookingState = BookingReceipt & { allocations?: readonly { targetId: string }[] };

function bookingReceipt(value: unknown): BookingReceipt {
  if (typeof value !== "object" || value === null
    || !("bookingId" in value) || typeof value.bookingId !== "string"
    || !("status" in value) || typeof value.status !== "string") {
    throw new TypeError("The booking receipt is invalid.");
  }
  return { bookingId: value.bookingId, status: value.status };
}

function client() {
  const csrf = document.cookie
    .split("; ")
    .find((cookie) => cookie.startsWith("__Host-reserbase.csrf="))
    ?.split("=")[1];
  return createReserbaseClient({
    baseUrl: `${window.location.origin}/api/reserbase/v1`,
    ...(csrf === undefined ? {} : { headers: { "x-csrf-token": csrf } }),
  });
}

function selection(mode: CustomerMode) {
  return [{ requirementId: requirementId(mode), targetKind: "RESOURCE", targetId: eligibleStylistId }];
}

export function SalonBrowserApp({
  organizationDefaultLocale,
}: Readonly<{ organizationDefaultLocale?: string }>) {
  const [mode, setMode] = useState<CustomerMode>("selected");
  const [localDate, setLocalDate] = useState(salonDate);
  const availabilityGeneration = useRef(0);
  const bookingAttempts = useRef(new Map<string, string>());
  const bookingReadGeneration = useRef(0);
  const [starts, setStarts] = useState<readonly string[]>([]);
  const [start, setStart] = useState("");
  const [booking, setBooking] = useState<BookingState | null>(null);
  const [detailsUnavailable, setDetailsUnavailable] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const [userLocale, setUserLocale] = useState("");
  const [pending, setPending] = useState<"availability" | "action">();
  const busy = pending !== undefined;
  const [paymentIntentId, setPaymentIntentId] = useState("");
  const [managementStatus, setManagementStatus] = useState("");
  const translator = createAdminTranslator({
    userLocale,
    ...(organizationDefaultLocale === undefined ? {} : { organizationDefaultLocale }),
  });

  async function run(action: () => Promise<void>, kind: "availability" | "action" = "action") {
    setPending(kind);
    setErrorCode("");
    try {
      await action();
    } catch (error) {
      setErrorCode(error instanceof ReserbaseApiError ? error.code : "UNEXPECTED_ERROR");
    } finally {
      setPending(undefined);
    }
  }

  async function readAvailability() {
    const generation = availabilityGeneration.current;
    const result = await client().availabilityRead({
      organizationId,
      query: {
        serviceOfferingId: offeringId(mode),
        startLocalDate: localDate,
        endLocalDate: localDate,
        durationMinutes: 60,
        displayTimeZone: "UTC",
      },
    }) as unknown as readonly { startInstant: string }[];
    if (generation !== availabilityGeneration.current) return;
    const values = result.map(({ startInstant }) => startInstant);
    setStarts(values);
    setStart(values[0] ?? "");
  }

  async function readBooking(bookingId: string, committed = false) {
    const generation = ++bookingReadGeneration.current;
    try {
      const state = await client().bookingRead({
        organizationId,
        path: { bookingId },
      }) as unknown as BookingState;
      if (generation !== bookingReadGeneration.current) return;
      setBooking(state);
      setDetailsUnavailable(false);
    } catch (error) {
      if (generation !== bookingReadGeneration.current) return;
      if (!committed) throw error;
      setDetailsUnavailable(true);
    }
  }

  async function book() {
    const intent = JSON.stringify([mode, start]);
    const idempotencyKey = bookingAttempts.current.get(intent) ?? crypto.randomUUID();
    bookingAttempts.current.set(intent, idempotencyKey);
    const result = bookingReceipt(await client().bookingCreate({
      organizationId,
      idempotencyKey,
      body: {
        serviceOfferingId: offeringId(mode),
        requestedTime: {
          kind: "ON_DEMAND",
          startInstant: start,
          endInstant: new Date(Date.parse(start) + 60 * 60 * 1_000).toISOString(),
          timeZone: "UTC",
        },
        participantIds: [],
        partySize: 1,
        resourceSelections: mode === "selected" ? selection(mode) : [],
      },
    }));
    bookingAttempts.current.delete(intent);
    setBooking(result);
    setManagementStatus("");
    setPaymentIntentId("");
    setDetailsUnavailable(false);
    await readBooking(result.bookingId, true);
  }

  async function manage(action: "approve" | "assign") {
    if (booking === null) return;
    const api = client();
    const parameters = {
      organizationId,
      idempotencyKey: crypto.randomUUID(),
      path: { bookingId: booking.bookingId },
      body: {
        requirementId: action === "approve" ? "approval" : requirementId("manual"),
        resourceSelections: selection(mode),
      },
    };
    const result = (action === "approve"
      ? await api.bookingApprove(parameters)
      : await api.bookingAssign(parameters)) as { status: string };
    setManagementStatus(result.status);
  }

  async function startPayment() {
    if (booking === null) return;
    const result = await client().paymentIntentCreate({
      organizationId,
      path: { bookingId: booking.bookingId },
      idempotencyKey: crypto.randomUUID(),
    }) as { paymentIntentId: string };
    setPaymentIntentId(result.paymentIntentId);
  }

  return (
    <main style={{ fontFamily: "system-ui", margin: "2rem auto", maxWidth: 760 }}>
      <h1>Salon reservation host</h1>
      <section aria-labelledby="bookings-heading" lang={translator.locale}>
        <h2 id="bookings-heading">{translator.translate("page.bookings.label")}</h2>
        <label>
          Language
          <select
            data-control="locale"
            value={userLocale}
            onChange={(event) => setUserLocale(event.target.value)}
          >
            <option value="">Organization default</option>
            <option value="en">English</option>
            <option value="ko">한국어</option>
            <option value="ja">日本語</option>
            <option value="de">Deutsch</option>
            <option value="fr">Français</option>
            <option value="es">Español</option>
          </select>
        </label>
        <form onSubmit={(event) => {
          event.preventDefault();
          void run(book);
        }}>
          <label>
            Stylist preference
            <select data-control="mode" value={mode} disabled={pending === "action"} onChange={(event) => {
              availabilityGeneration.current += 1;
              bookingReadGeneration.current += 1;
              setMode(event.target.value as CustomerMode);
              setStarts([]);
              setStart("");
              setBooking(null);
              setManagementStatus("");
              setPaymentIntentId("");
            }}>
              <option value="selected">stylist-eligible</option>
              <option value="automatic">Any eligible stylist</option>
              <option value="deferred">Request approval</option>
              <option value="manual">Request manual assignment</option>
              <option value="payment">Paid appointment</option>
            </select>
          </label>
          <label>
            Date
            <input
              data-control="date" type="date" value={localDate}
              onChange={(event) => {
                availabilityGeneration.current += 1;
                setLocalDate(event.target.value);
                setStarts([]);
                setStart("");
              }}
            />
          </label>
          <button data-action="check" disabled={busy} type="button" onClick={() => void run(readAvailability, "availability")}>
            Check availability
          </button>
          <label>
            Available start (UTC)
            <select data-control="start" value={start} onChange={(event) => setStart(event.target.value)}>
              <option value="">Choose a time</option>
              {starts.map((instant) => <option key={instant} value={instant}>{instant.slice(11, 16)}</option>)}
            </select>
          </label>
          <button data-action="book" disabled={busy || start === ""} type="submit">Book appointment</button>
        </form>
        <form onSubmit={(event) => {
          event.preventDefault();
          void run(() => readBooking(lookupId));
        }}>
          <label>
            Booking identifier
            <input
              data-control="lookup" value={lookupId}
              onChange={(event) => setLookupId(event.target.value)}
            />
          </label>
          <button data-action="lookup" disabled={busy || lookupId === ""} type="submit">
            Find booking
          </button>
        </form>
      </section>
      {booking === null ? null : (
        <section aria-label="Committed booking">
          <h2>Booking</h2>
          <p>{booking.bookingId}</p>
          <p data-result="booking" data-booking-id={booking.bookingId}>
            {booking.status}{booking.allocations === undefined
              ? ""
              : ` · ${booking.allocations.map(({ targetId }) => targetId).join(", ") || "Unassigned"}`}
          </p>
          {booking.allocations === undefined && (
            <p role="status">{detailsUnavailable ? "Booking saved. Details could not be loaded." : "Loading booking details"}</p>
          )}
          {managementStatus === "" ? null : (
            <p role="status">Booking action recorded: {managementStatus}</p>
          )}
          <button data-action="refresh" disabled={busy} type="button"
            onClick={() => void run(() => readBooking(booking.bookingId))}
          >
            Refresh booking
          </button>
          {mode === "deferred" ? (
            <button data-action="approve" disabled={busy} type="button" onClick={() => void run(() => manage("approve"))}>
              Approve appointment
            </button>
          ) : null}
          {mode === "manual" ? (
            <button data-action="assign" disabled={busy} type="button" onClick={() => void run(() => manage("assign"))}>
              Assign stylist
            </button>
          ) : null}
          {mode === "payment" && paymentIntentId === "" ? (
            <button data-action="pay" disabled={busy} type="button" onClick={() => void run(startPayment)}>
              Start payment
            </button>
          ) : null}
          {paymentIntentId === "" ? null : <p role="status">Payment requested</p>}
        </section>
      )}
      {errorCode === "" ? null : <p role="alert">{errorCode}</p>}
    </main>
  );
}
