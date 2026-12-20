import assert from "node:assert/strict";
import { relative } from "node:path";

const referenceConfig = ["--config", "apps/reference-next/vitest.config.ts"];
const sqliteServerSuites = [
  "audit-idempotency", "auth-routes", "booking-series", "booking-transitions",
  "caldav-server", "delivery-administration", "extensions", "host-booking",
  "interaction-routes", "job-execution", "notification-jobs", "notification-recovery",
  "outbox-jobs", "payment-saga", "public-authorization-service",
  "public-operation-services", "rest-api", "waitlist-promotion", "webhook-jobs",
];
const sqliteAuthSuites = [
  "default-credentials", "exchange-credentials", "oauth-interactions", "oauth-oidc-conformance",
];

function suite(id, files, {
  requiredNames,
  pattern,
  env = {},
  timeoutMilliseconds,
  config = ["--project", "integration"],
} = {}) {
  return {
    id, files, env, pattern, requiredNames,
    collectArgs: ["exec", "vitest", "list", "--no-file-parallelism", ...config, ...files, "--json"],
    args: [
      "exec", "vitest", "run", "--no-file-parallelism", "--no-allowOnly",
      ...config,
      ...files,
      ...(pattern === undefined ? [] : ["--testNamePattern", pattern]),
      ...(timeoutMilliseconds === undefined ? [] : ["--testTimeout", String(timeoutMilliseconds)]),
    ],
  };
}

export function verifyFunctionalReceipt(root, spec, collected, report) {
  assert(report.success && report.numPassedTests > 0 && report.numFailedTests === 0
    && report.numFailedTestSuites === 0 && (report.numRuntimeErrorTestSuites ?? 0) === 0,
  `Functional suite ${spec.id} did not pass`);
  const files = new Set(spec.files);
  assert.deepEqual(new Set(collected.map(({ file }) => relative(root, file))), files,
    "Collected release files differ from the suite specification");

  const pattern = spec.pattern === undefined ? undefined : new RegExp(spec.pattern, "u");
  const expected = collected.map(({ file, name }) => ({
    file: relative(root, file), name,
    status: pattern !== undefined && !pattern.test(name.replaceAll(" > ", " ")) ? "skipped" : "passed",
  }));
  const selected = expected.filter(({ status }) => status === "passed");
  if (spec.requiredNames !== undefined) {
    const names = new Set(selected.map(({ name }) => name));
    assert(spec.requiredNames.every((name) => names.has(name)), "A required release test was not selected");
    if (pattern !== undefined) assert.equal(names.size, spec.requiredNames.length, "Release selection changed");
  }
  const observed = report.testResults.flatMap(({ name, assertionResults }) => assertionResults.map(
    ({ ancestorTitles, title, status }) => ({ file: relative(root, name), name: [...ancestorTitles, title].join(" > "), status }),
  ));
  const order = (items) => items.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
  assert.equal(new Set(expected.map(({ file, name }) => JSON.stringify([file, name]))).size, expected.length,
    "Duplicate collected release test identity");
  assert.deepEqual(order(observed), order(expected), "Release test identity or disposition changed");
  assert.equal(report.numPassedTests, selected.length);
  assert.equal(report.numPendingTests, expected.length - selected.length);
  assert.equal(report.numTodoTests, 0);
  assert.equal(report.numTotalTests, expected.length);
  return observed;
}

const liveSeriesCases = [
  "promotes an eligible series waitlist entry after a committed series exclusion",
  "promotes an eligible ordinary waitlist entry after a committed series exclusion",
  "promotes an eligible series waitlist entry after a committed series move",
];

const reservationEngineCases = [
  "finite occurrence contention does not overbook",
  "on-demand contention does not overbook",
  "effective overlaps use half-open boundaries and buffers",
  "multi-resource and multi-date guards are canonical",
  "transient contention retries the complete mutation",
  "retry exhaustion returns stable contention",
  "concurrent idempotency returns one stored outcome",
  "termination before commit rolls back and releases locks",
  "termination after commit replays without another mutation",
  "expired holds stop consuming database-time capacity",
  "cancellation, reschedule, and quantity changes preserve capacity",
  "a series conflict rolls back every member",
  "the configured maximum series persists atomically",
  "unrelated inventory can progress independently",
  "tenant identifiers do not cross inventory families",
  "migrations reverse exactly while preserving host state",
];

const referenceProbeCases = [
  "reports aggregate migrations and SQLite's single-node limit without initializing the primary",
  "liveness reports process availability without opening the database",
  "anonymous detailed probes leave a cold database untouched",
  "readiness checks an already migrated database on a cold application instance",
  "readiness does not create a missing database or migration ledger",
  "readiness detects a pending migration until its ledger entry is restored",
  "readiness recovers when the initialized database can answer queries again",
];

function integrationFiles(directory, names) {
  return names.map((name) => `${directory}/test/${name}.integration.test.ts`);
}

export function databaseFunctionalCommands(target) {
  const { key, dialect, namespaceStrategy } = target;
  const mysql = dialect === "mysql";
  const tier = mysql ? key : dialect;
  const mysqlNamespace = mysql
    ? { RESERBASE_STAGE6_MYSQL_NAMESPACE_STRATEGY: namespaceStrategy }
    : {};
  const commands = [
    suite("reservation-engine", integrationFiles("packages/typeorm", ["stage-2-matrix"]), {
      env: { RESERBASE_TEST_DIALECTS: dialect },
      pattern: `Stage 2 reservation engine matrix: ${key} `,
      requiredNames: reservationEngineCases.map((name) => `Stage 2 reservation engine matrix: ${key} > ${key}: ${name}`),
    }),
    suite("booking-list", integrationFiles("packages/server", ["booking-list-database-matrix"]), {
      env: { RESERBASE_BOOKING_LIST_DIALECTS: dialect },
      pattern: `filters ordered cursor pages on '${key}'$`,
      requiredNames: [`booking list database visibility matrix > filters ordered cursor pages on '${key}'`],
    }),
    suite("caldav-booking-truth", integrationFiles("packages/server", ["caldav-database-matrix"]), {
      pattern: `preserves booking truth on '${key}'$`,
      requiredNames: [`CalDAV database behavior matrix > preserves booking truth on '${key}'`],
    }),
    suite("oauth-persistence", integrationFiles("packages/auth", ["oauth-persistence-matrix"]), {
      env: mysqlNamespace,
      pattern: `on ${dialect}$`,
      requiredNames: [`OAuth persistence matrix > persists configuration and serializes adapter initialization on ${dialect}`],
    }),
    suite("delivery-persistence", integrationFiles("packages/typeorm", [
      "outbox-schema", "notification-schema", "webhook-schema", "payment-schema",
    ]), {
      env: { RESERBASE_STAGE5_DIALECT: tier },
    }),
  ];

  const deliveryAuthority = suite(
    "reference-delivery-authority",
    integrationFiles("apps/reference-next", ["delivery-service-principal-dialect"]),
    {
      env: { ...mysqlNamespace, RESERBASE_STAGE5_REFERENCE_DIALECT: dialect },
    },
  );
  if (dialect === "sqlite") {
    return [
      ...commands,
      suite("sqlite-public-services", integrationFiles("packages/server", sqliteServerSuites), {
        env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: "sqlite-prefix" },
      }),
      suite("sqlite-identity", integrationFiles("packages/auth", sqliteAuthSuites)),
      suite("sqlite-reference-probes", ["apps/reference-next/test/probes.test.ts"], {
        config: referenceConfig,
        requiredNames: referenceProbeCases,
      }),
      suite("sqlite-reference-host", [
        "administration", "delivery-administration", "oauth-endpoints", "operation-composition",
        "payment-callback-route", "production-server", "public-api", "shared-auth-persistence", "stage-3-production",
      ].map((name) => `apps/reference-next/test/${name}.test.ts`), {
        config: referenceConfig,
      }),
      deliveryAuthority,
    ];
  }

  commands.push(
    suite("delivery-administration", integrationFiles("packages/server", ["delivery-administration"]), {
      env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: key },
      timeoutMilliseconds: 30_000,
    }),
    suite("waitlist-promotion", integrationFiles("packages/server", ["waitlist-promotion-dialect"]), {
      env: { RESERBASE_STAGE5_WAITLIST_VARIANT: tier },
    }),
    suite("series-waitlist-release", integrationFiles("packages/server", ["booking-series"]), {
      env: { RESERBASE_STAGE5_WAITLIST_VARIANT: tier },
      pattern: `^(?:${liveSeriesCases.join("|")})$`,
      requiredNames: liveSeriesCases,
      timeoutMilliseconds: 30_000,
    }),
    deliveryAuthority,
  );
  if (dialect === "postgres") {
    commands.push(
      suite("oauth-live-provider", integrationFiles("packages/auth", ["oauth-live-provider"])),
      suite("payment-capture-expiry", integrationFiles("packages/server", ["payment-capture-postgres"]), {
        env: { RESERBASE_STAGE5_CAPTURE_POSTGRES: "1" },
        requiredNames: [
          "retains a capture without advancing a hold that expires while inventory is locked",
          "rejects a fresh payment intent on a hold that expires while inventory is locked",
        ],
      }),
    );
  }
  return commands;
}
