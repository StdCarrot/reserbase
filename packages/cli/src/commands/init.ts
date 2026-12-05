import { readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { installationConfigFile, loadConfig, resolveInstallationConfig } from "../config/load-config.js";
import { composeProxy, composeRoute } from "../files/compose-host.js";
import {
  applyChanges,
  assertInstallationRoot,
  createProposal,
  inspect,
  readProjectFile,
  type ProposedChange,
} from "../files/proposed-change.js";
import { renderAdminPage } from "../templates/admin-page.js";
import { renderRoute } from "../templates/api-route.js";
import { renderProxy } from "../templates/proxy.js";
import { defaultInstallation, defaultServerAdapter, renderConfig } from "../templates/reserbase-config.js";

const shimFile = "reserbase.config.ts";
const handlerFile = /^(route|page)\.(?:tsx?|jsx?|mjs|cjs)$/;
const interception = /^\(\.{1,3}\)/;
const entryFile = /^(proxy|middleware)\.(?:tsx?|jsx?|mjs|cjs)$/;

function importShim(path: string) {
  const target = relative(dirname(path), "reserbase.config").replaceAll("\\", "/");
  return target.startsWith(".") ? target : `./${target}`;
}

function staticSegments(path: string) {
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => !/^[A-Za-z0-9~-][A-Za-z0-9._~-]*$/u.test(segment))) {
    throw new Error("Installation mounts must use literal Next.js path segments.");
  }
  return segments;
}

function marker(kind: string, path = "") {
  return `// Reserbase installation ${kind}${path === "" ? "" : ` ${path}`}\n`;
}

function addChange(changes: ProposedChange[], path: string, before: string | undefined, after: string) {
  if (before !== after) changes.push({ path, before, after });
}

function managed(
  changes: ProposedChange[],
  path: string,
  before: string | undefined,
  signature: string,
  render: () => string,
) {
  if (before?.replace(/\r\n/u, "\n").startsWith(signature)) return;
  if (before?.startsWith("// Reserbase installation ")) {
    throw new Error(`Installation settings conflict with the existing shim at ${path}.`);
  }
  addChange(changes, path, before, signature.replaceAll("\n", before?.includes("\r\n") ? "\r\n" : "\n") + render());
}

async function appDirectory(root: string) {
  const candidates = [];
  for (const path of ["app", "src/app"]) {
    const stats = await inspect(root, path);
    if (stats !== undefined && !stats.isDirectory()) throw new Error(`Expected a directory at ${path}.`);
    if (stats !== undefined) candidates.push(path);
  }
  if (candidates.length !== 1) throw new Error("Installation requires one Next.js App Router directory.");
  return candidates[0];
}

async function proxyFile(root: string, app: string) {
  const entries: string[] = [];
  for (const folder of ["", "src"]) {
    const stats = folder === "" ? undefined : await inspect(root, folder);
    if (folder !== "" && stats === undefined) continue;
    if (stats !== undefined && !stats.isDirectory()) {
      throw new Error(`Expected a directory at ${folder}.`);
    }
    for (const name of await readdir(join(root, folder))) {
      if (entryFile.test(name)) entries.push(folder === "" ? name : `${folder}/${name}`);
    }
  }
  if (entries.length > 1 || entries.some((path) => path.includes("middleware."))) {
    throw new Error("Installation requires a single Next.js Proxy without a separate middleware.");
  }
  const path = entries[0] ?? (app === "app" ? "proxy.ts" : "src/proxy.ts");
  if (entries.length > 0 && dirname(path) !== dirname(app)) {
    throw new Error("Existing Proxy location does not match the App Router directory.");
  }
  return path;
}

interface AppEntry {
  path: string;
  pattern: string[];
}

async function appEntries(root: string, folder: string, pattern: string[] = []): Promise<AppEntry[]> {
  const entries: AppEntry[] = [];
  for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    const path = `${folder}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      await inspect(root, path);
    } else if (entry.isDirectory()) {
      await inspect(root, path);
      if (interception.test(entry.name)) {
        throw new Error(`Cannot determine the route overlap of ${path}.`);
      }
      const transparent = entry.name.startsWith("@") || /^\(.+\)$/.test(entry.name);
      entries.push(...await appEntries(root, path, transparent ? pattern : [...pattern, entry.name]));
    } else if (entry.isFile() && handlerFile.test(entry.name)) {
      entries.push({ path, pattern });
    }
  }
  return entries;
}

function overlaps(pattern: string[], mount: string[]) {
  for (const [index, part] of pattern.entries()) {
    if (part.startsWith("[...") || part.startsWith("[[...")) return true;
    if (index >= mount.length) return true;
    if (!part.startsWith("[") && part !== mount[index]) return false;
  }
  return pattern.length >= mount.length;
}

function routeCandidate(entry: AppEntry, app: string, mount: string[]) {
  const prefix = entry.pattern.slice(0, -1);
  const tail = entry.pattern.at(-1) ?? "";
  return entry.path === `${app}/${entry.pattern.join("/")}/route.ts`
    && /^\[\[?\.\.\.[A-Za-z0-9_]+\]\]?$/u.test(tail)
    && (tail.startsWith("[[") || prefix.length < mount.length)
    && prefix.every((part, index) => part === mount[index]);
}

export async function planInstallation(directory: string) {
  const root = await realpath(resolve(directory));
  await assertInstallationRoot(root);
  if (await readProjectFile(root, "package.json") === undefined) {
    throw new Error("Installation requires a host package.json.");
  }
  const app = await appDirectory(root);
  const installation = await inspect(root, installationConfigFile);
  const config = installation === undefined
    ? resolveInstallationConfig(defaultInstallation)
    : await loadConfig(root);
  const { apiPath, administrationPath, caldavPath } = config.mounts;
  const apiMount = staticSegments(apiPath);
  const adminMount = staticSegments(administrationPath);
  const davMount = staticSegments(caldavPath);
  const apiTarget = `${app}/${apiMount.join("/")}/[[...path]]/route.ts`;
  const adminTarget = `${app}/${adminMount.join("/")}/[[...path]]/page.tsx`;
  const routes = await appEntries(root, app);
  const proxy = await proxyFile(root, app);
  const existingProxy = await readProjectFile(root, proxy);
  const candidates = routes.filter((entry) => overlaps(entry.pattern, apiMount));

  if (candidates.length > 1 || candidates.some((entry) => !routeCandidate(entry, app, apiMount))) {
    throw new Error("Existing application routes overlap the Reserbase API mount and cannot be composed.");
  }
  if (routes.some((entry) => entry.path !== adminTarget
    && overlaps(entry.pattern, adminMount))) {
    throw new Error("Existing application routes overlap the Reserbase administration mount.");
  }
  if (routes.some((entry) => overlaps(entry.pattern, davMount))) {
    throw new Error("Existing application routes overlap the Reserbase CalDAV mount.");
  }

  const changes: ProposedChange[] = [];
  let serverModule = config.adapters.server;
  if (serverModule === defaultInstallation.adapters.server) {
    const adapterPath = "reserbase.server.ts";
    const javascript = await readProjectFile(root, "reserbase.server.js");
    const typescript = await readProjectFile(root, adapterPath);
    if (javascript !== undefined && typescript !== undefined) {
      throw new Error("The server adapter resolves to multiple files.");
    }
    if (javascript === undefined) {
      serverModule = `./${adapterPath}`;
      if (typescript === undefined) addChange(changes, adapterPath, undefined, defaultServerAdapter);
    }
  }
  const customModules = [
    ...(config.adapters.server === defaultInstallation.adapters.server ? [] : [config.adapters.server]),
    ...(config.adapters.database === undefined ? [] : [config.adapters.database]),
  ];
  for (const module of customModules) {
    const path = module.slice(2);
    if (!(await inspect(root, path))?.isFile()) {
      throw new Error(`Configured adapter is missing at ${path}.`);
    }
  }

  const existingConfig = await readProjectFile(root, shimFile);
  const signature = JSON.stringify([config.mounts, config.adapters, serverModule]);
  managed(changes, shimFile, existingConfig, marker("configuration", signature), () => {
    if (existingConfig !== undefined) throw new Error(`Refusing to overwrite ${shimFile}.`);
    return renderConfig(config, serverModule);
  });
  if (installation === undefined) {
    addChange(changes, installationConfigFile, undefined, JSON.stringify(defaultInstallation, null, 2) + "\n");
  }

  const api = candidates[0]?.path ?? apiTarget;
  const currentApi = await readProjectFile(root, api);
  managed(changes, api, currentApi, marker("API", apiPath), () => currentApi === undefined
    ? renderRoute(importShim(api))
    : composeRoute(api, currentApi, importShim(api)));

  const currentAdmin = await readProjectFile(root, adminTarget);
  managed(changes, adminTarget, currentAdmin, marker("administration", administrationPath), () => {
    if (currentAdmin !== undefined) throw new Error(`Refusing to overwrite ${adminTarget}.`);
    return renderAdminPage(importShim(adminTarget));
  });
  managed(changes, proxy, existingProxy, marker("Proxy", caldavPath), () => existingProxy === undefined
    ? renderProxy(importShim(proxy))
    : composeProxy(proxy, existingProxy, importShim(proxy), caldavPath));

  return createProposal(root, changes, config);
}

export async function applyInstallation(directory: string, review: string) {
  const root = await realpath(resolve(directory));
  const proposal = await planInstallation(root);
  if (proposal.review !== review) {
    throw new Error("Installation changes differ from the reviewed proposal. Preview again.");
  }
  if (proposal.changes.length > 0) await applyChanges(root, proposal.changes);
  return proposal.changes.length;
}
