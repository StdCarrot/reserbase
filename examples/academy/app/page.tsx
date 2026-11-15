import { headers } from "next/headers.js";

import { AcademyBrowserApp } from "../src/browser-app.js";

export default async function Page() {
  const language = (await headers()).get("accept-language")?.split(",")[0]?.trim() ?? "";
  return <AcademyBrowserApp language={language} />;
}
