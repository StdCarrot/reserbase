function code(value: unknown) {
  if (
    typeof value === "object"
    && value !== null
    && "code" in value
    && typeof value.code === "string"
  ) {
    return value.code;
  }
  return "DAV_OPERATION_FAILED";
}

function status(value: string) {
  if (value === "AUTHENTICATED_PRINCIPAL_REQUIRED") return 401;
  if (
    value === "AUTHORIZATION_DENIED"
    || value === "BOOKING_NOT_FOUND"
    || value === "TENANT_RECORD_NOT_FOUND"
  ) {
    return 404;
  }
  if (value === "INVENTORY_CONTENTION") return 503;
  if (
    value === "IDEMPOTENCY_CONFLICT"
    || value === "IDEMPOTENCY_IN_PROGRESS"
    || value.endsWith("_CONFLICT")
  ) {
    return 409;
  }
  if (
    value.endsWith("_INVALID")
    || value.endsWith("_REQUIRED")
    || value.startsWith("REQUEST_")
  ) {
    return 400;
  }
  return value === "DAV_OPERATION_FAILED" ? 500 : 422;
}

function elementName(value: string) {
  return value.toLowerCase().replaceAll("_", "-")
    .replace(/[^a-z0-9-]/gu, "");
}

export function davErrorResponse(error: unknown) {
  const stableCode = code(error);
  const responseStatus = status(stableCode);
  const body = '<?xml version="1.0" encoding="utf-8"?>'
    + '<D:error xmlns:D="DAV:" '
    + 'xmlns:R="urn:reserbase:params:xml:ns:caldav">'
    + `<R:${elementName(stableCode)}/></D:error>`;
  return new Response(body, {
    status: responseStatus,
    headers: {
      "cache-control": "no-store",
      "content-type": "application/xml; charset=utf-8",
      ...(stableCode === "INVENTORY_CONTENTION"
        ? { "retry-after": "1" }
        : {}),
    },
  });
}
