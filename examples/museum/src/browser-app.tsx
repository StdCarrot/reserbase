"use client";

import {
  ReserbaseApiError,
  createReserbaseBookingClient,
  createReserbaseClient,
  type BookingAvailabilitySlot,
  type ReserbaseClientConfig,
} from "@reserbase/sdk";
import {
  createBrowserSessionObserver, customerBrowserFetch, customerRequestHeaders, submitCustomerIntent,
} from "@reserbase/example-shared/browser-session";
import { useRef, useState, useSyncExternalStore } from "react";

import { admissionProducts, museumOrganizationId } from "./admission.js";

const API_PATH = "/api/reserbase/v1";

function clientConfig(sessionGeneration: string): ReserbaseClientConfig {
  return {
    baseUrl: window.location.origin + API_PATH,
    credentials: "same-origin",
    headers: customerRequestHeaders(sessionGeneration),
    fetch: customerBrowserFetch,
  };
}

export function MuseumBrowserApp() {
  const [observer] = useState(() => createBrowserSessionObserver(API_PATH));
  const { generation, checking } = useSyncExternalStore(observer.subscribe, observer.getSnapshot, observer.getServerSnapshot);
  return <>
    {checking && <main aria-busy="true"><h1>Museum admission host</h1><p role="status">Checking session</p></main>}
    {generation !== undefined && <div hidden={checking}>
      <MuseumBookingView key={generation} sessionGeneration={generation} />
    </div>}
  </>;
}

function MuseumBookingView({ sessionGeneration }: { readonly sessionGeneration: string }) {
  const [serviceOfferingId, setServiceOfferingId] = useState<string>(admissionProducts[0].id);
  const dateInput = useRef<HTMLInputElement>(null);
  const availabilityGeneration = useRef(0);
  const bookingAttempts = useRef(new Map<string, string>());
  const [slots, setSlots] = useState<readonly BookingAvailabilitySlot[]>([]);
  const [selection, setSelection] = useState(0);
  const partyInput = useRef<HTMLInputElement>(null);
  const newPartyInput = useRef<HTMLInputElement>(null);
  const [bookingId, setBookingId] = useState<string>();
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
    const found = await createReserbaseBookingClient(clientConfig(sessionGeneration)).availabilityRead({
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
    const input = {
      organizationId: museumOrganizationId,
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
    };
    const reserved = await submitCustomerIntent(bookingAttempts.current, ["reserve", input], async (idempotencyKey) => {
      const receipt = await createReserbaseBookingClient(clientConfig(sessionGeneration)).bookingCreate({
        ...input, idempotencyKey,
      });
      if (typeof receipt !== "object" || receipt === null
        || !("bookingId" in receipt) || typeof receipt.bookingId !== "string"
        || !("status" in receipt) || typeof receipt.status !== "string") {
        throw new TypeError("The admission receipt is invalid.");
      }
      return { bookingId: receipt.bookingId, status: receipt.status };
    });
    setBookingId(reserved.bookingId);
    setNewPartySize(partySize);
    setStatus(reserved.status);
  }

  async function changeParty() {
    if (bookingId === undefined) return;
    const partySize = newPartyInput.current?.valueAsNumber;
    if (partySize === undefined || !Number.isSafeInteger(partySize) || !newPartyInput.current?.validity.valid) {
      setStatus("Enter a valid party size");
      return;
    }
    const input = {
      organizationId: museumOrganizationId,
      path: { bookingId },
      body: { partySize, resourceSelections: [] },
    };
    await submitCustomerIntent(bookingAttempts.current, ["party-size", input], (idempotencyKey) => (
      createReserbaseClient(clientConfig(sessionGeneration)).bookingChangePartySize({ ...input, idempotencyKey })
    ));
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
      {bookingId === undefined ? null : <section key={bookingId} aria-label="Change admission" data-booking-id={bookingId}>
        <h2>Reservation</h2>
        <p>{bookingId}</p>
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
