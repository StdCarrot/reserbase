import type { ProbeComponentResult, ProbeResult, ReserbaseInstance } from "@reserbase/core";

import type { ExtensionRegistry } from "../extensions/extension-registry.js";

const READINESS_DEADLINE_MILLISECONDS = 2_000;

export function boundedOperationalCheck<T>(
  check: (signal: AbortSignal) => T | PromiseLike<T>,
  failure: (reason: "failed" | "timeout") => T,
) {
  let inFlight: Promise<T> | undefined;
  return () => {
    if (inFlight !== undefined) return inFlight;

    const controller = new AbortController();
    let resolve!: (result: T) => void;
    const response = new Promise<T>((complete) => { resolve = complete; });
    inFlight = response;
    const timer = setTimeout(() => {
      resolve(failure("timeout"));
      controller.abort();
    }, READINESS_DEADLINE_MILLISECONDS);

    // Retain the timeout result while an uncooperative adapter is still active.
    void Promise.resolve().then(() => check(controller.signal)).then(
      resolve,
      () => resolve(failure("failed")),
    ).finally(() => {
      clearTimeout(timer);
      inFlight = undefined;
    });
    return response;
  };
}

function failedReadiness(reason: "failed" | "timeout"): ProbeResult {
  return {
    components: [{
      name: "readiness",
      status: "unavailable",
      errorCode: reason === "timeout" ? "READINESS_CHECK_TIMEOUT" : "READINESS_CHECK_FAILED",
    }],
  };
}

function publicReadinessResult(result: ProbeResult): ProbeResult {
  if (!Array.isArray(result?.components)) {
    throw new TypeError("Readiness result is invalid");
  }
  return {
    components: Array.from(result.components, ({ name, status, errorCode }) => {
      if (
        typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(name)
        || (status !== "available" && status !== "degraded" && status !== "unavailable")
        || (errorCode !== undefined
          && (typeof errorCode !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(errorCode)))
      ) {
        throw new TypeError("Readiness result is invalid");
      }
      return { name, status, ...(errorCode === undefined ? {} : { errorCode }) };
    }),
  };
}

export function createReadinessCheck(
  core: ReserbaseInstance,
  extensions?: ExtensionRegistry,
) {
  const checkDatabase = boundedOperationalCheck(
    async (signal) => publicReadinessResult(await core.readiness(signal)),
    failedReadiness,
  );
  const checks = extensions?.healthIndicators.map((indicator) => {
    const unavailable = (
      errorCode: string,
    ): ProbeComponentResult => ({
      name: indicator.name,
      status: indicator.critical ? "unavailable" : "degraded",
      errorCode,
    });
    return boundedOperationalCheck(async (signal): Promise<ProbeComponentResult> => {
      const result = await indicator.check(signal);
      return result.status === "available"
        ? { name: indicator.name, status: "available" }
        : unavailable("INTEGRATION_UNAVAILABLE");
    }, (reason) => unavailable(
      reason === "timeout" ? "INTEGRATION_CHECK_TIMEOUT" : "INTEGRATION_CHECK_FAILED",
    ));
  }) ?? [];

  return async (): Promise<ProbeResult> => {
    const [database, ...integrations] = await Promise.all([
      checkDatabase(),
      ...checks.map((check) => check()),
    ]);
    return { components: [...database.components, ...integrations] };
  };
}
