import { redirect } from "next/navigation.js";

export const runtime = "nodejs";

function interactionPath(path: readonly string[]) {
  const segment = path[0] ?? "sign-in";
  if (
    path.length > 1
    || !["sign-in", "password-reset", "totp", "recovery", "consent"]
      .includes(segment)
  ) {
    return "/api/reserbase/auth/interactions/sign-in";
  }
  return `/api/reserbase/auth/interactions/${segment}`;
}

export default async function MeetingRoomAuthenticationPage(props: Readonly<{
  params: Promise<Readonly<{ path?: readonly string[] }>>;
  searchParams: Promise<Readonly<Record<string, string | string[] | undefined>>>;
}>) {
  const [{ path = [] }, searchParams] = await Promise.all([
    props.params,
    props.searchParams,
  ]);
  const target = new URL(
    interactionPath(path),
    "https://reserbase.invalid",
  );
  for (const [name, raw] of Object.entries(searchParams)) {
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (value !== undefined) target.searchParams.append(name, value);
    }
  }
  redirect(`${target.pathname}${target.search}`);
}
