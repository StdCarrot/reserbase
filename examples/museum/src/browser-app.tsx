"use client";

import {
  ReserbaseApiError,
  createReserbaseBookingClient,
  createReserbaseClient,
  type BookingAvailabilitySlot,
  type ReserbaseClientConfig,
} from "@reserbase/sdk";
import { useRef, useState } from "react";

import { admissionProducts, museumOrganizationId } from "./admission.js";

function clientConfig(): ReserbaseClientConfig {
  const csrf = document.cookie.split("; ").find((cookie) => (
    cookie.startsWith("__Host-reserbase.csrf=")
  ))?.slice("__Host-reserbase.csrf=".length);
  return {
    baseUrl: window.location.origin + "/api/reserbase/v1",
    headers: csrf === undefined ? {} : { "x-csrf-token": decodeURIComponent(csrf) },
  };
}

type CreatedAdmission = Readonly<{ bookingId: string; status: string }>;

export function MuseumBrowserApp() {
  const [serviceOfferingId, setServiceOfferingId] = useState<string>(admissionProducts[0].id);
  const dateInput = useRef<HTMLInputElement>(null);
  const availabilityGeneration = useRef(0);
  const bookingAttempts = useRef(new Map<string, string>());
  const [slots, setSlots] = useState<readonly BookingAvailabilitySlot[]>([]);
  const [selection, setSelection] = useState(0);
  const partyInput = useRef<HTMLInputElement>(null);
  const newPartyInput = useRef<HTMLInputElement>(null);
  const [booking, setBooking] = useState<CreatedAdmission>();
  const [newPartySize, setNewPartySize] = useState(1);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setStatus("");
    try {
      await action();
    } catch (error) {
      setStatus(error instanceof ReserbaseApiError ? error.code : "Reservation request failed");
    } finally {
      setBusy(false);
    }
  }

  function clearSlots() {
    availabilityGeneration.current += 1;
    setSlots([]);
    setSelection(0);
  }

  async function search() {
    clearSlots();
    const generation = availabilityGeneration.current;
    const date = dateInput.current?.value;
    if (!date) {
      setStatus("Choose a visit date");
      return;
    }
    const found = await createReserbaseBookingClient(clientConfig()).availabilityRead({
      organizationId: museumOrganizationId,
      query: {
        serviceOfferingId,
        startLocalDate: date,
        endLocalDate: date,
        durationMinutes: 60,
      },
    });
    if (generation !== availabilityGeneration.current) return;
    setSlots(found);
    setStatus(found.length === 0 ? "No admission times available" : "Admission times available");
  }

  async function reserve() {
    const slot = slots[selection];
    if (slot === undefined) return;
    const partySize = partyInput.current?.valueAsNumber;
    if (partySize === undefined || !Number.isSafeInteger(partySize) || !partyInput.current?.validity.valid) {
      setStatus("Enter a valid party size");
      return;
    }
    const intent = JSON.stringify([serviceOfferingId, slot.occurrenceId, slot.startInstant, slot.endInstant, partySize]);
    const idempotencyKey = bookingAttempts.current.get(intent) ?? crypto.randomUUID();
    bookingAttempts.current.set(intent, idempotencyKey);
    const reserved = await createReserbaseBookingClient(clientConfig()).bookingCreate({
      organizationId: museumOrganizationId,
      idempotencyKey,
      body: {
        serviceOfferingId,
        requestedTime: slot.occurrenceId === undefined
          ? {
              kind: "ON_DEMAND",
              startInstant: slot.startInstant,
              endInstant: slot.endInstant,
              timeZone: slot.displayTimeZone,
            }
          : { kind: "FIXED_OCCURRENCE", occurrenceId: slot.occurrenceId },
        partySize,
        participantIds: [],
        resourceSelections: [],
      },
    }) as CreatedAdmission;
    bookingAttempts.current.delete(intent);
    setBooking(reserved);
    setNewPartySize(partySize);
    setStatus(reserved.status);
  }

  async function changeParty() {
    if (booking === undefined) return;
    const partySize = newPartyInput.current?.valueAsNumber;
    if (partySize === undefined || !Number.isSafeInteger(partySize) || !newPartyInput.current?.validity.valid) {
      setStatus("Enter a valid party size");
      return;
    }
    await createReserbaseClient(clientConfig()).bookingChangePartySize({
      organizationId: museumOrganizationId,
      idempotencyKey: crypto.randomUUID(),
      path: { bookingId: booking.bookingId },
      body: { partySize, resourceSelections: [] },
    });
    setStatus("Party size updated to " + partySize);
  }

  return (
    <main style={{ fontFamily: "system-ui", margin: "2rem auto", maxWidth: 760 }}>
      <h1>Museum admission host</h1>
      <section aria-label="Book admission">
        <p>
          <label>
            Admission product{" "}
            <select value={serviceOfferingId} onChange={(event) => {
              setServiceOfferingId(event.target.value);
              clearSlots();
            }}>
              {admissionProducts.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
        </p>
        <p>
          <label>
            Visit date{" "}
            <input type="date" ref={dateInput} onChange={clearSlots} />
          </label>
        </p>
        <button type="button" disabled={busy} onClick={() => void run(search)}>
          Find admission times
        </button>
        {slots.length === 0 ? null : <>
          <p>
            <label>
              Admission time{" "}
              <select value={selection} onChange={(event) => setSelection(Number(event.target.value))}>
                {slots.map((slot, index) => (
                  <option key={slot.occurrenceId ?? slot.startInstant} value={index}>
                    {slot.startInstant.slice(11, 16)} UTC
                  </option>
                ))}
              </select>
            </label>
          </p>
          <p>
            <label>
              Party size{" "}
              <input type="number" ref={partyInput} min={1} max={100} defaultValue={1} />
            </label>
          </p>
          <button type="button" disabled={busy} onClick={() => void run(reserve)}>
            Book admission
          </button>
        </>}
      </section>
      <p role="status" aria-live="polite">{status}</p>
      {booking === undefined ? null : <section key={booking.bookingId} aria-label="Change admission" data-booking-id={booking.bookingId}>
        <h2>Reservation</h2>
        <p>{booking.bookingId}</p>
        <p>
          <label>
            New party size{" "}
            <input type="number" ref={newPartyInput} min={1} max={100} defaultValue={newPartySize} />
          </label>
        </p>
        <button type="button" disabled={busy} onClick={() => void run(changeParty)}>
          Change party size
        </button>
      </section>}
    </main>
  );
}
