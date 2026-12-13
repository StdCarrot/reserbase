"use client";

import type { ExtensionAdminPageRegistration } from "@reserbase/admin";
import * as React from "react";

export const VehiclePage: ExtensionAdminPageRegistration["render"] = ({ apiBaseUrl, session, verifySession }) => {
  const [result, setResult] = React.useState("");

  return (
    <section>
      <h1>Vehicles</h1>
      <form action={async (form) => {
        if (verifySession?.() === false) return;
        const vehicleId = String(form.get("vehicleId") ?? "");
        setResult("");
        try {
          if (vehicleId === "" || vehicleId === "." || vehicleId === ".." || /[/\\]/u.test(vehicleId)) {
            throw new TypeError("Vehicle identifier is invalid.");
          }
          const response = await fetch(
            `${apiBaseUrl}/extensions/auto-service/vehicle-summaries/${encodeURIComponent(vehicleId)}`,
            {
              credentials: "same-origin",
              redirect: "error",
              headers: session.organizationId === undefined
                ? {}
                : { "x-organization-id": session.organizationId },
            },
          );
          if (verifySession?.() === false) return;
          if (!response.ok || response.redirected) {
            setResult(response.status === 404 ? "Vehicle unavailable" : "Vehicle lookup failed");
            return;
          }
          const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
          if (mediaType !== "application/json") throw new TypeError("Vehicle facts are invalid.");
          const vehicle: unknown = await response.json();
          if (verifySession?.() === false) return;
          if (typeof vehicle !== "object" || vehicle === null || Array.isArray(vehicle)) {
            throw new TypeError("Vehicle facts are invalid.");
          }
          const fields = vehicle as Record<string, unknown>;
          const facts = [fields.category, fields.manufacturer, fields.model];
          if (typeof fields.vehicleId !== "string" || !facts.every((fact) => fact === null || typeof fact === "string")) {
            throw new TypeError("Vehicle facts are invalid.");
          }
          setResult([fields.vehicleId, ...facts]
            .filter((value) => value !== null).join(" · "));
        } catch {
          if (verifySession?.() !== false) setResult("Vehicle lookup failed");
        }
      }}>
        <label>Vehicle identifier <input name="vehicleId" required /></label>
        <button type="submit">Find vehicle</button>
      </form>
      <p role="status">{result}</p>
    </section>
  );
};
