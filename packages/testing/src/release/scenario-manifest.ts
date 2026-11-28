export const RELEASE_IMPLEMENTATIONS = Object.freeze([
  "meeting-room", "auto-service", "salon", "clinic", "museum", "academy",
] as const);

export const RELEASE_SCENARIO_TARGETS = Object.freeze([
  "postgres", "mysql", "sqlite",
] as const);

export type ReleaseImplementation = typeof RELEASE_IMPLEMENTATIONS[number];
export type ReleaseScenarioTarget = typeof RELEASE_SCENARIO_TARGETS[number];
export type ReleaseScenarioSurface = "headless" | "browser" | "protocol" | "contention";

export interface ReleaseScenarioKey {
  readonly implementation: ReleaseImplementation;
  readonly target: ReleaseScenarioTarget;
  readonly namespaceStrategy?: "database";
  readonly surface: ReleaseScenarioSurface;
  readonly id: string;
}

export interface ReleaseScenarioObservation {
  readonly publicState: unknown;
  readonly persistedState: unknown;
  readonly locale?: string;
  readonly timeZone?: string;
}

export interface ReleaseScenarioContext extends ReleaseScenarioKey {
  readonly origin: string;
  readonly origins: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly interruptionDirectories: readonly string[];
  originProcessId(index: number): number;
  originOutput(index: number): { readonly stdout: string; readonly stderr: string };
  interruptOrigin(index: number): Promise<void>;
  replaceOrigin(index: number): Promise<void>;
  record(evidence: ReleaseScenarioObservation): void;
}

export interface ReleaseScenarioCase {
  readonly id: string;
  readonly surface: ReleaseScenarioSurface;
  run(context: ReleaseScenarioContext): void | Promise<void>;
}

export interface ReleaseScenarioModule {
  readonly releaseScenarios: readonly ReleaseScenarioCase[];
  prepareReleaseHost?(context: ReleaseScenarioContext): void | Promise<void>;
  cleanupReleaseHost?(context: ReleaseScenarioContext): void | Promise<void>;
}

const verticalCases = {
  "meeting-room": {
    headless: ["MR-01", "MR-02", "MR-03", "MR-04", "MR-05", "CX-01", "CX-02", "CX-03", "CX-09"],
    browser: ["MR-04", "CX-01", "CX-02", "CX-09"],
    protocol: ["CX-09"],
  },
  "auto-service": {
    headless: ["VS-01", "VS-02", "VS-03", "VS-04", "VS-06", "CX-05", "CX-10", "CX-13"],
    browser: ["CX-10"],
    contention: ["VS-05", "VS-06"],
  },
  salon: {
    headless: ["SA-03", "CX-04", "CX-11"],
    browser: ["SA-01", "SA-02", "SA-03", "SA-04", "CX-04", "CX-07"],
    protocol: ["CX-04"],
    contention: ["SA-05"],
  },
  clinic: {
    headless: ["CL-01", "CL-02", "CL-03", "CL-04", "CL-05", "CL-06"],
    contention: ["CL-07"],
  },
  museum: {
    headless: ["MU-05", "CX-04", "CX-06"],
    browser: ["MU-01", "MU-02", "MU-03", "MU-04", "MU-06", "CX-04"],
    protocol: ["CX-04"],
    contention: ["MU-01", "MU-03", "MU-05", "MU-06", "CX-06"],
  },
  academy: {
    headless: ["AC-02", "AC-03", "CX-03"],
    browser: ["AC-01", "AC-02", "AC-03", "AC-04", "AC-05", "CX-07"],
    protocol: ["AC-05", "CX-08"],
    contention: ["AC-04", "AC-06"],
  },
} as const satisfies Readonly<Record<ReleaseImplementation, Partial<Record<ReleaseScenarioSurface, readonly string[]>>>>;

const commonContention = [
  "CC-01", "CC-02", "CC-03", "CC-04", "CC-05", "CC-06",
  "CC-07", "CC-08", "CC-09", "CC-10", "CC-11", "CC-12",
] as const;

function requirements(implementation: ReleaseImplementation, target: ReleaseScenarioTarget) {
  const cases: Partial<Record<ReleaseScenarioSurface, readonly string[]>> = verticalCases[implementation];
  const browser = cases.browser ?? [];
  const headless = new Set([
    ...cases.headless ?? [],
    ...(target === "postgres" ? [] : browser),
  ]);
  const contention = commonContention.filter((id) => id !== (implementation === "academy" ? "CC-02" : "CC-11"));
  const groups: Readonly<Record<ReleaseScenarioSurface, Iterable<string>>> = {
    headless,
    browser: target === "postgres" ? browser : [],
    protocol: cases.protocol ?? [],
    contention: [...cases.contention ?? [], ...contention],
  };
  const rows: ReleaseScenarioKey[] = (Object.keys(groups) as ReleaseScenarioSurface[]).flatMap((surface) => (
    Array.from(groups[surface], (id) => Object.freeze({ implementation, target, surface, id }))
  ));
  if (implementation === "auto-service" && target === "mysql") {
    rows.push(Object.freeze({ implementation, target, namespaceStrategy: "database", surface: "headless", id: "CX-13" }));
  }
  return rows;
}

export const REQUIRED_RELEASE_SCENARIOS = Object.freeze(RELEASE_IMPLEMENTATIONS.flatMap((implementation) => (
  RELEASE_SCENARIO_TARGETS.flatMap((target) => requirements(implementation, target))
)));

export const RELEASE_SCENARIO_DEFERRALS = Object.freeze([
  Object.freeze({ implementation: "meeting-room", target: "postgres", surface: "contention", id: "CX-12", gate: "performance-benchmark" }),
  Object.freeze({ implementation: "museum", target: "postgres", surface: "contention", id: "CX-12", gate: "performance-benchmark" }),
] as const);

export function releaseScenarioKey(row: ReleaseScenarioKey) {
  const variant = row.namespaceStrategy === undefined ? row.target : `${row.target}-${row.namespaceStrategy}`;
  return [row.implementation, variant, row.surface, row.id].join("/");
}

export function releaseScenarioCaseKey(row: Pick<ReleaseScenarioKey, "surface" | "id">) {
  return [row.surface, row.id].join("/");
}

function requireExactKeys(expected: ReadonlySet<string>, actual: readonly string[], kind: string) {
  const observed = new Set<string>();
  for (const key of actual) {
    if (observed.has(key)) throw new Error(`Duplicate ${kind}: ${key}`);
    if (!expected.has(key)) throw new Error(`Unsupported ${kind}: ${key}`);
    observed.add(key);
  }
  const missing = [...expected].filter((key) => !observed.has(key));
  if (missing.length > 0) throw new Error(`Missing ${kind}: ${missing.join(", ")}`);
}

export function assertReleaseScenarioRegistry(
  implementation: ReleaseImplementation,
  cases: readonly ReleaseScenarioCase[],
  selected: readonly ReleaseScenarioKey[] = REQUIRED_RELEASE_SCENARIOS,
) {
  if (!Array.isArray(cases)) throw new TypeError(`Missing ${implementation} release case registry`);
  const supported = new Set(REQUIRED_RELEASE_SCENARIOS
    .filter((row) => row.implementation === implementation)
    .map(releaseScenarioCaseKey));
  const registered = new Map<string, ReleaseScenarioCase>();
  for (const entry of cases) {
    const key = releaseScenarioCaseKey(entry);
    if (registered.has(key)) throw new Error(`Duplicate ${implementation} release case: ${key}`);
    if (!supported.has(key)) throw new Error(`Unsupported ${implementation} release case: ${key}`);
    if (typeof entry.run !== "function") throw new TypeError(`Release case must provide a function: ${key}`);
    registered.set(key, entry);
  }
  const missing = Array.from(new Set(selected.filter((row) => row.implementation === implementation)
    .map(releaseScenarioCaseKey))).filter((key) => !registered.has(key));
  if (missing.length > 0) throw new Error(`Missing ${implementation} release case: ${missing.join(", ")}`);
  return registered;
}

export function assertReleaseScenarioExecutions(
  required: readonly ReleaseScenarioKey[],
  executed: readonly string[],
) {
  const expected = new Set(required.map(releaseScenarioKey));
  if (expected.size !== required.length) throw new Error("Duplicate required release execution");
  requireExactKeys(expected, executed, "release execution");
}

type EvidenceValue = null | boolean | number | string | readonly EvidenceValue[] | EvidenceRecord;
interface EvidenceRecord { readonly [key: string]: EvidenceValue }
const credentialField = /^(?:authorization|cookie|set.cookie|password|credential|secret|(?:access|refresh|csrf|session|bearer)?token|sessionid|connection(?:string|url)|databaseurl)$/iu;
const credentialValue = /(?:^|\s)(?:Bearer|Basic)\s+[\w+/=-]{8,}|(?:mysql|postgres(?:ql)?):\/\/[^\s]+/iu;

function evidenceValue(value: unknown, remaining: number): EvidenceValue {
  if (remaining === 0) throw new TypeError("Release evidence exceeds the permitted depth");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string" && value.length <= 4096) {
    if (credentialValue.test(value)) throw new TypeError("Release evidence contains a credential");
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value) && value.length <= 256) {
    return Object.freeze(value.map((item) => evidenceValue(item, remaining - 1)));
  }
  if (typeof value === "object" && (Object.getPrototypeOf(value) === Object.prototype
    || Object.getPrototypeOf(value) === null)) {
    const items = Object.entries(value);
    if (items.length <= 256) {
      return Object.freeze(Object.fromEntries(items.map(([key, item]) => {
        if (credentialField.test(key)) throw new TypeError("Release evidence contains a credential");
        return [key, evidenceValue(item, remaining - 1)];
      })));
    }
  }
  throw new TypeError("Release evidence must contain bounded JSON values");
}

export function createObservedReleaseEvidence(input: ReleaseScenarioObservation) {
  if (input.publicState === undefined || input.persistedState === undefined) {
    throw new TypeError("Both public and persisted release evidence are required");
  }
  const locale = new Intl.Locale(input.locale ?? "en").toString();
  const timeZone = new Intl.DateTimeFormat(locale, { timeZone: input.timeZone ?? "UTC" }).resolvedOptions().timeZone;
  return Object.freeze({
    publicState: evidenceValue(input.publicState, 12),
    persistedState: evidenceValue(input.persistedState, 12),
    locale,
    timeZone,
  });
}
