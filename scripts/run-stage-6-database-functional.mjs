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
  expectedTests,
  expectedSkips = 0,
  skipReason,
  env = {},
  pattern,
  timeoutMilliseconds,
  config = ["--project", "integration"],
}) {
  return {
    id,
    args: [
      "exec", "vitest", "run", "--no-file-parallelism",
      ...config,
      ...files,
      ...(pattern === undefined ? [] : ["--testNamePattern", pattern]),
      ...(timeoutMilliseconds === undefined ? [] : ["--testTimeout", String(timeoutMilliseconds)]),
    ],
    env,
    expectedTests,
    expectedSkips,
    ...(skipReason === undefined ? {} : { skipReason }),
  };
}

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
      expectedTests: 16,
      expectedSkips: mysql ? 16 : 0,
      skipReason: mysql ? "The other MySQL namespace has its own release target." : undefined,
    }),
    suite("caldav-booking-truth", integrationFiles("packages/server", ["caldav-database-matrix"]), {
      pattern: `preserves booking truth on '${key}'$`,
      expectedTests: 1,
      expectedSkips: 3,
      skipReason: "Each of the three other namespace tiers runs on its own release target.",
    }),
    suite("oauth-persistence", integrationFiles("packages/auth", ["oauth-persistence-matrix"]), {
      env: mysqlNamespace,
      pattern: `on ${dialect}$`,
      expectedTests: 1,
      expectedSkips: 2,
      skipReason: "The two other database engines run on their own release targets.",
    }),
    suite("delivery-persistence", integrationFiles("packages/typeorm", [
      "outbox-schema", "notification-schema", "webhook-schema", "payment-schema",
    ]), {
      env: { RESERBASE_STAGE5_DIALECT: tier },
      expectedTests: 7,
    }),
  ];

  const deliveryAuthority = suite(
    "reference-delivery-authority",
    integrationFiles("apps/reference-next", ["delivery-service-principal-dialect"]),
    {
      env: { ...mysqlNamespace, RESERBASE_STAGE5_REFERENCE_DIALECT: dialect },
      expectedTests: 1,
    },
  );
  if (dialect === "sqlite") {
    return [
      ...commands,
      suite("sqlite-public-services", integrationFiles("packages/server", sqliteServerSuites), {
        env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: "sqlite-prefix" },
        expectedTests: 238,
      }),
      suite("sqlite-identity", integrationFiles("packages/auth", sqliteAuthSuites), {
        expectedTests: 14,
      }),
      suite("sqlite-reference-probes", ["apps/reference-next/test/probes.test.ts"], {
        config: referenceConfig,
        expectedTests: 6,
      }),
      suite("sqlite-reference-host", [
        "administration", "delivery-administration", "oauth-endpoints", "operation-composition",
        "production-server", "public-api", "shared-auth-persistence", "stage-3-production",
      ].map((name) => `apps/reference-next/test/${name}.test.ts`), {
        config: referenceConfig,
        expectedTests: 41,
      }),
      deliveryAuthority,
    ];
  }

  commands.push(
    suite("delivery-administration", integrationFiles("packages/server", ["delivery-administration"]), {
      env: { RESERBASE_STAGE6_DELIVERY_ADMIN_TIER: key },
      expectedTests: 3,
      timeoutMilliseconds: 30_000,
    }),
    suite("waitlist-promotion", integrationFiles("packages/server", ["waitlist-promotion-dialect"]), {
      env: { RESERBASE_STAGE5_WAITLIST_VARIANT: tier },
      expectedTests: 1,
    }),
    deliveryAuthority,
  );
  if (dialect === "postgres") {
    commands.push(suite("oauth-live-provider", integrationFiles("packages/auth", ["oauth-live-provider"]), {
      expectedTests: 1,
    }));
  }
  return commands;
}
