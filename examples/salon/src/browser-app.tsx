"use client";

import { createAdminTranslator } from "@reserbase/admin";
import {
  createBrowserSessionObserver, customerBrowserFetch, customerRequestHeaders, submitCustomerIntent,
} from "@reserbase/example-shared/browser-session";
import { ReserbaseApiError, createReserbaseClient } from "@reserbase/sdk";
import { useRef, useState, useSyncExternalStore } from "react";

import {
  eligibleStylistId, offeringId, organizationId, requirementId, salonDate, type SalonMode,
} from "./catalog.js";

type CustomerMode = SalonMode;
type BookingReceipt = Readonly<{ bookingId: string; status: string }>;
type BookingState = BookingReceipt & { assignedResourceIds?: readonly string[]; canConfirmHold?: boolean };
const API_PATH = "/api/reserbase/v1";

function bookingReceipt(value: unknown): BookingReceipt {
  if (typeof value !== "object" || value === null
    || !("bookingId" in value) || typeof value.bookingId !== "string"
    || !("status" in value) || typeof value.status !== "string") {
    throw new TypeError("The booking receipt is invalid.");
  }
  return { bookingId: value.bookingId, status: value.status };
}

function client(sessionGeneration: string) {
  return createReserbaseClient({
    baseUrl: `${window.location.origin}${API_PATH}`,
    credentials: "same-origin",
    headers: customerRequestHeaders(sessionGeneration),
    fetch: customerBrowserFetch,
  });
}

function selection(mode: CustomerMode) {
  return [{ requirementId: requirementId(mode), targetKind: "RESOURCE", targetId: eligibleStylistId }];
}

export function SalonBrowserApp(props: Readonly<{ organizationDefaultLocale?: string }>) {
  const [observer] = useState(() => createBrowserSessionObserver(API_PATH));
  const { generation, checking } = useSyncExternalStore(observer.subscribe, observer.getSnapshot, observer.getServerSnapshot);
  return <>
    {checking && <main aria-busy="true"><h1>Salon reservation host</h1><p role="status">Checking session</p></main>}
    {generation !== undefined && <div hidden={checking}>
      <SalonBookingView key={generation} sessionGeneration={generation} {...props} />
    </div>}
  </>;
}

function SalonBookingView({ organizationDefaultLocale, sessionGeneration }: Readonly<{
  organizationDefaultLocale?: string;
  sessionGeneration: string;
}>) {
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
    const result = await client(sessionGeneration).availabilityRead({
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
      const state = await client(sessionGeneration).bookingRead({
        organizationId,
        path: { bookingId },
      });
      const receipt = bookingReceipt(state);
      if (typeof state !== "object" || state === null || !("allocations" in state) || !Array.isArray(state.allocations)) {
        throw new TypeError("The booking assignments are invalid.");
      }
      const assignedResourceIds = state.allocations.map((allocation: unknown) => {
        if (typeof allocation !== "object" || allocation === null
          || !("targetId" in allocation) || typeof allocation.targetId !== "string") {
          throw new TypeError("The booking assignment is invalid.");
        }
        return allocation.targetId;
      });
      if (generation !== bookingReadGeneration.current) return;
      const canConfirmHold = receipt.status === "HOLD"
        && "serviceOfferingId" in state && state.serviceOfferingId === offeringId("hold")
        && "unmetRequirements" in state && Array.isArray(state.unmetRequirements) && state.unmetRequirements.length === 0;
      setBooking({ ...receipt, assignedResourceIds, canConfirmHold });
      setDetailsUnavailable(false);
    } catch (error) {
      if (generation !== bookingReadGeneration.current) return;
      if (!committed) throw error;
      setDetailsUnavailable(true);
    }
  }

  async function book() {
    const result = await submitCustomerIntent(bookingAttempts.current, ["book", mode, start], async (idempotencyKey) => (
      bookingReceipt(await client(sessionGeneration).bookingCreate({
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
      }))
    ));
    setBooking(result);
    setLookupId("");
    setManagementStatus("");
    setPaymentIntentId("");
    setDetailsUnavailable(false);
    await readBooking(result.bookingId, true);
  }

  async function manage(action: "approve" | "assign") {
    const bookingId = lookupId || booking?.bookingId;
    if (!bookingId) return;
    const api = client(sessionGeneration);
    const parameters = {
      organizationId,
      path: { bookingId },
      body: {
        requirementId: action === "approve" ? "approval" : requirementId("manual"),
        resourceSelections: selection(mode),
      },
    };
    const result = await submitCustomerIntent(bookingAttempts.current, [action, parameters], async (idempotencyKey) => (
      bookingReceipt(await (action === "approve"
        ? api.bookingApprove({ ...parameters, idempotencyKey })
        : api.bookingAssign({ ...parameters, idempotencyKey })))
    ));
    setManagementStatus(result.status);
  }

  async function confirmHold() {
    if (booking === null || booking.canConfirmHold !== true) return;
    const input = { organizationId, path: { bookingId: booking.bookingId } };
    const result = await submitCustomerIntent(bookingAttempts.current, ["confirm-hold", input], async (idempotencyKey) => (
      bookingReceipt(await client(sessionGeneration).bookingConfirmHold({ ...input, idempotencyKey }))
    ));
    setBooking({ ...booking, ...result, canConfirmHold: false });
  }

  async function startPayment() {
    if (booking === null) return;
    const intent = {
      organizationId,
      path: { bookingId: booking.bookingId },
    };
    const result = await submitCustomerIntent(bookingAttempts.current, ["payment", intent], async (idempotencyKey) => {
      const payment = await client(sessionGeneration).paymentIntentCreate({ ...intent, idempotencyKey });
      if (typeof payment !== "object" || payment === null
        || !("paymentIntentId" in payment) || typeof payment.paymentIntentId !== "string") {
        throw new TypeError("The payment receipt is invalid.");
      }
      return { paymentIntentId: payment.paymentIntentId };
    });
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
              setLookupId("");
              setManagementStatus("");
              setPaymentIntentId("");
            }}>
              <option value="selected">stylist-eligible</option>
              <option value="automatic">Any eligible stylist</option>
              <option value="deferred">Request approval</option>
              <option value="manual">Request manual assignment</option>
              <option value="payment">Paid appointment</option>
              <option value="hold">Hold an appointment</option>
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
          {mode === "deferred" && (lookupId !== "" || booking !== null) && (
            <button data-action="approve" disabled={busy} type="button" onClick={() => void run(() => manage("approve"))}>
              Approve appointment
            </button>
          )}
          {mode === "manual" && (lookupId !== "" || booking !== null) && (
            <button data-action="assign" disabled={busy} type="button" onClick={() => void run(() => manage("assign"))}>
              Assign stylist
            </button>
          )}
        </form>
        {managementStatus !== "" && <p role="status">Booking action recorded: {managementStatus}</p>}
      </section>
      {booking === null ? null : (
        <section aria-label="Committed booking">
          <h2>Booking</h2>
          <p>{booking.bookingId}</p>
          <p data-result="booking" data-booking-id={booking.bookingId}>
            {booking.status}{booking.assignedResourceIds === undefined
              ? ""
              : ` · ${booking.assignedResourceIds.join(", ") || "Unassigned"}`}
          </p>
          {booking.assignedResourceIds === undefined && (
            <p role="status">{detailsUnavailable ? "Booking saved. Details could not be loaded." : "Loading booking details"}</p>
          )}
          <button data-action="refresh" disabled={busy} type="button"
            onClick={() => void run(() => readBooking(booking.bookingId))}
          >
            Refresh booking
          </button>
          {booking.canConfirmHold === true && (
            <button data-action="confirm-hold" disabled={busy} type="button" onClick={() => void run(confirmHold)}>
              Confirm hold
            </button>
          )}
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
