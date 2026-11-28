"use client";

import type { ExtensionAdminPageRegistration } from "@reserbase/admin";
import { useState } from "react";

export const VehiclePage: ExtensionAdminPageRegistration["render"] = ({ apiBaseUrl, session }) => {
  const [result, setResult] = useState("");

  return (
    <section>
      <h1>Vehicles</h1>
      <form action={async (form) => {
        const vehicleId = String(form.get("vehicleId") ?? "");
        setResult("");
        try {
          const response = await fetch(
            `${apiBaseUrl}/extensions/auto-service/vehicles/${encodeURIComponent(vehicleId)}`,
            {
              headers: session.organizationId === undefined
                ? {}
                : { "x-organization-id": session.organizationId },
            },
          );
          if (!response.ok) {
            setResult(response.status === 404 ? "Vehicle unavailable" : "Vehicle lookup failed");
            return;
          }
          const vehicle = await response.json() as {
            readonly vehicleId: string;
            readonly category: string | null;
            readonly manufacturer: string | null;
            readonly model: string | null;
          };
          setResult([vehicle.vehicleId, vehicle.category, vehicle.manufacturer, vehicle.model]
            .filter((value) => value !== null).join(" · "));
        } catch {
          setResult("Vehicle lookup failed");
        }
      }}>
        <label>Vehicle identifier <input name="vehicleId" required /></label>
        <button type="submit">Find vehicle</button>
      </form>
      <p role="status">{result}</p>
    </section>
  );
};
