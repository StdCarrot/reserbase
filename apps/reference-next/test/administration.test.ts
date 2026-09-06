import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";

import {
  renderReferenceAdministration,
  runtime,
} from "../app/admin/reserbase/[[...path]]/page.js";
import { referenceNextReserbase } from "../src/reserbase.js";

describe("reference administration mount", () => {
  test("uses the configured Node.js administration path", async () => {
    const page = renderReferenceAdministration({
      path: [],
      session: {
        authenticated: false,
        locale: "en",
        timeZone: "UTC",
        requestId: "reference-anonymous-administration",
        capabilities: {},
      },
    });
    const html = renderToStaticMarkup(page);

    expect(runtime).toBe("nodejs");
    expect(referenceNextReserbase.publicMountPaths.administrationPath).toBe(
      "/admin/reserbase",
    );
    expect(html).toContain("Reserbase administration");
    expect(html).toContain("No administration sections are available.");
    expect(html).not.toContain("raw permissions");
  });
});
