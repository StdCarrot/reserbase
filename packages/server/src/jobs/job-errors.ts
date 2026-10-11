import { createOutboxFailureMetadata } from "@reserbase/core";

function bounded(value: unknown, label: string, maximum: number) {
  if (typeof value !== "string" || value.trim().length === 0 || Array.from(value).length > maximum) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

abstract class ClassifiedJobError extends Error {
  abstract readonly classification: "TRANSIENT" | "PERMANENT";
  readonly code: string;
  protected constructor(code: string, message: string) {
    super(bounded(message, "Job error message", 1_024));
    this.code = bounded(code, "Job error code", 128);
  }
}

export class JobTransientError extends ClassifiedJobError {
  readonly classification = "TRANSIENT" as const;
  constructor(code: string, message: string) { super(code, message); }
}

export class JobPermanentError extends ClassifiedJobError {
  readonly classification = "PERMANENT" as const;
  constructor(code: string, message: string) { super(code, message); }
}

const LIBRARY_JOB_ERROR_METADATA = Object.freeze({
  JOB_DEADLINE_EXCEEDED: Object.freeze({
    classification: "TRANSIENT" as const,
  }),
  JOB_NOT_REGISTERED: Object.freeze({
    classification: "PERMANENT" as const,
  }),
});

export function classifyJobError(error: unknown) {
  if (error instanceof JobTransientError || error instanceof JobPermanentError) {
    const libraryMetadata = LIBRARY_JOB_ERROR_METADATA[
      error.code as keyof typeof LIBRARY_JOB_ERROR_METADATA
    ];
    if (
      libraryMetadata !== undefined
      && libraryMetadata.classification === error.classification
    ) {
      return createOutboxFailureMetadata(
        error.code as "JOB_DEADLINE_EXCEEDED" | "JOB_NOT_REGISTERED",
      );
    }
    return createOutboxFailureMetadata(
      error.classification === "TRANSIENT"
        ? "CLASSIFIED_TRANSIENT_JOB_ERROR"
        : "CLASSIFIED_PERMANENT_JOB_ERROR",
    );
  }
  return createOutboxFailureMetadata("UNEXPECTED_JOB_ERROR");
}
