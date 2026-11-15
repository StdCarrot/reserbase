import { cookies } from "next/headers.js";

import { SalonBrowserApp } from "../src/browser-app.js";

export const dynamic = "force-dynamic";

export default async function Page() {
  const session = (await cookies()).get("__Host-reserbase_session");
  const organizationDefaultLocale = session === undefined
    ? undefined
    : process.env.RESERBASE_SALON_ORGANIZATION_LOCALE ?? "ko";
  return <SalonBrowserApp {...(organizationDefaultLocale === undefined ? {} : { organizationDefaultLocale })} />;
}
