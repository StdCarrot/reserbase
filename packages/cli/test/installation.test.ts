import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { applyInstallation, planInstallation } from "../src/commands/init.js";

const roots: string[] = [];

async function host() {
  const root = await mkdtemp(join(tmpdir(), "reserbase-install-"));
  roots.push(root);
  await mkdir(join(root, "app"));
  await writeFile(join(root, "package.json"), "{}\n");
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true }),
  ));
});

describe("host installation", () => {
  it("previews a diff and applies only the reviewed version, then becomes a no-op", async () => {
    const root = await host();
    const proposal = await planInstallation(root);
    expect(proposal.diff).toContain("+++ b/reserbase.config.json");
    expect(proposal.diff).toContain("+++ b/app/api/reserbase/v1/[[...path]]/route.ts");
    expect(await readdir(root)).toEqual(["app", "package.json"]);
    await expect(applyInstallation(root, "wrong")).rejects.toThrow(/review/i);
    expect(await readdir(root)).toEqual(["app", "package.json"]);
    await applyInstallation(root, proposal.review);
    const route = await readFile(join(root, "app/api/reserbase/v1/[[...path]]/route.ts"), "utf8");
    const admin = await readFile(join(root, "app/admin/reserbase/[[...path]]/page.tsx"), "utf8");
    expect(route).toContain('runtime = "nodejs"');
    expect(admin).toContain("csrfCookieName={csrfCookieName}");
    expect((await planInstallation(root)).diff).toBe("");
  });

  it("composes an existing default Proxy and standard Route Handler in place", async () => {
    const root = await host();
    const directory = join(root, "app/api/reserbase/[[...path]]");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "route.ts"), 'export function GET() { return new Response("host API"); }\n');
    await writeFile(join(root, "proxy.ts"), 'export default function proxy() { return new Response("host Proxy"); }\n');
    const proposal = await planInstallation(root);
    expect(proposal.diff).toContain("+++ b/proxy.ts");
    expect(proposal.diff).toContain("[Host source omitted]");
    expect(proposal.diff).not.toContain("host Proxy");
    await applyInstallation(root, proposal.review);
    expect(await readFile(join(root, "proxy.ts"), "utf8")).toContain("composeReserbaseProxy");
    expect(await readFile(join(directory, "route.ts"), "utf8")).toContain("isReserbaseApiRequest");
    expect(await readdir(join(root, "app/api/reserbase"))).toEqual(["[[...path]]"]);
    expect((await planInstallation(root)).diff).toBe("");
  });

  it("refuses ambiguous existing Proxy configuration", async () => {
    const root = await host();
    await writeFile(join(root, "proxy.ts"), 'export const config = { matcher: process.env.HOST_MATCHER };\nexport default function proxy() {}\n');
    await expect(planInstallation(root)).rejects.toThrow(/matcher|compose/i);
  });
  it("omits unchanged credential literals and shows accurate zero-context hunks", async () => {
    const root = await host();
    const proxy = join(root, "proxy.ts");
    await writeFile(proxy, [
      'import type { NextRequest } from "next/server";',
      'const token = "UNCHANGED_CREDENTIAL_SENTINEL";',
      'export default function proxy(request: NextRequest) {',
      '  return new Response(token + request.url);',
      '}',
      '',
    ].join("\n"));
    const proposal = await planInstallation(root);
    expect(proposal.diff).not.toContain("UNCHANGED_CREDENTIAL_SENTINEL");
    expect(proposal.diff).not.toContain('import type { NextRequest }');
    expect(proposal.diff).toContain("@@ -0,0 +1,1 @@\n+[Host source omitted]");
    expect(proposal.diff).toContain("@@ -3,1 +4,1 @@\n-[Host source omitted]");
    expect(proposal.diff).toContain("@@ -5,0 +7,");
    expect((await planInstallation(root)).review).toBe(proposal.review);

    const before = await readFile(proxy, "utf8");
    await writeFile(proxy, before.replace("UNCHANGED_CREDENTIAL_SENTINEL", "ROTATED_CREDENTIAL_SENTINEL"));
    const changed = await planInstallation(root);
    expect(changed.diff).toBe(proposal.diff);
    expect(changed.review).not.toBe(proposal.review);
    await expect(applyInstallation(root, proposal.review)).rejects.toThrow(/review/i);
  });

  it("refuses a stale review after an external change", async () => {
    const root = await host();
    const proxy = join(root, "proxy.ts");
    await writeFile(proxy, "export function proxy() { return undefined; }\n");
    const initial = await planInstallation(root);
    const hostEdit = "export function proxy() { return new Response('owner edit'); }\n";
    await writeFile(proxy, hostEdit);
    await expect(applyInstallation(root, initial.review)).rejects.toThrow(/review/i);
    expect(await readFile(proxy, "utf8")).toBe(hostEdit);
    expect(await readdir(root)).toEqual(["app", "package.json", "proxy.ts"]);
  });

  it("retains a static Proxy matcher and puts custom App Router shims under src", async () => {
    const root = await host();
    await rm(join(root, "app"), { recursive: true });
    await mkdir(join(root, "src/app"), { recursive: true });
    await writeFile(join(root, "reserbase.config.json"), JSON.stringify({
      version: 1,
      mounts: { apiPath: "/api/custom", administrationPath: "/manage/bookings", caldavPath: "/custom/dav" },
      database: { namespace: { dialect: "postgres", schema: "reservations" }, connectionEnv: "DATABASE_URL" },
      adapters: { server: "./reserbase.server.js" },
    }));
    const proxy = join(root, "src/proxy.ts");
    await writeFile(proxy, [
      'export const config = { matcher: ["/dashboard", "/help"] };',
      'export function proxy() { return new Response("host"); }',
      "",
    ].join("\r\n"));
    const proposal = await planInstallation(root);
    expect(proposal.diff).toContain("+++ b/src/app/api/custom/[[...path]]/route.ts");
    expect(proposal.diff).toContain("+++ b/src/app/manage/bookings/[[...path]]/page.tsx");
    await applyInstallation(root, proposal.review);
    const source = await readFile(proxy, "utf8");
    expect(source).toContain('matcher: ["/dashboard", "/help", "/custom/dav/:path*"]');
    expect(source).toContain("export const proxy = reserbaseProxy;");
    expect(source.replaceAll("\r\n", "")).not.toContain("\n");
    expect((await planInstallation(root)).diff).toBe("");
  });

  it("refuses symlink traversal into a different directory", async () => {
    const root = await host();
    const outside = await host();
    await symlink(join(outside, "app"), join(root, "app/api"));
    await expect(planInstallation(root)).rejects.toThrow(/symbolic link/i);
    expect(await readdir(join(outside, "app"))).toEqual([]);
  });

  it("refuses composition with Route Handler settings that could cache authorization", async () => {
    const root = await host();
    const directory = join(root, "app/api/reserbase/[[...path]]");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "route.ts"), [
      'export const dynamic = "force-static";',
      'export function GET() { return new Response("host API"); }',
    ].join("\n"));
    await expect(planInstallation(root)).rejects.toThrow(/cache or restrict/i);
  });

});
