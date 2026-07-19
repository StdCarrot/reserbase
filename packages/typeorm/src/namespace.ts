export type DatabaseNamespaceConfig =
  | Readonly<{
      dialect: "postgres";
      schema?: string;
    }>
  | Readonly<{
      dialect: "mysql";
      database?: string;
      tablePrefix?: string;
    }>
  | Readonly<{
      dialect: "sqlite";
      tablePrefix?: string;
    }>;

export type DatabaseNamespace =
  | Readonly<{
      dialect: "postgres";
      strategy: "schema";
      schema: string;
    }>
  | Readonly<{
      dialect: "mysql";
      strategy: "database";
      database: string;
    }>
  | Readonly<{
      dialect: "mysql";
      strategy: "prefix";
      tablePrefix: string;
    }>
  | Readonly<{
      dialect: "sqlite";
      strategy: "prefix";
      tablePrefix: string;
    }>;

const defaultPostgresSchema = "reserbase";
const defaultTablePrefix = "rb_";
const identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const invalidIdentifierMessage =
  "Database namespace identifiers must start with a letter or underscore and contain only letters, numbers, and underscores";

function validateIdentifier(
  identifier: string,
  maximumLength?: Readonly<{ characters: number; dialectName: string }>,
) {
  if (!identifierPattern.test(identifier)) {
    throw new TypeError(invalidIdentifierMessage);
  }

  if (maximumLength !== undefined && identifier.length > maximumLength.characters) {
    throw new TypeError(
      `${maximumLength.dialectName} identifiers must not exceed ${maximumLength.characters} characters`,
    );
  }

  return identifier;
}

export function createDatabaseNamespace(
  config: DatabaseNamespaceConfig,
): DatabaseNamespace {
  if (config.dialect === "postgres") {
    return Object.freeze({
      dialect: "postgres",
      strategy: "schema",
      schema: validateIdentifier(config.schema ?? defaultPostgresSchema, {
        characters: 63,
        dialectName: "PostgreSQL",
      }),
    });
  }

  if (
    config.dialect === "mysql"
    && config.database !== undefined
    && config.tablePrefix !== undefined
  ) {
    throw new TypeError(
      "MySQL database and tablePrefix cannot be configured together",
    );
  }

  if (config.dialect === "mysql" && config.database !== undefined) {
    return Object.freeze({
      dialect: "mysql",
      strategy: "database",
      database: validateIdentifier(config.database, {
        characters: 64,
        dialectName: "MySQL",
      }),
    });
  }

  return Object.freeze({
    dialect: config.dialect,
    strategy: "prefix",
    tablePrefix: validateIdentifier(config.tablePrefix ?? defaultTablePrefix),
  });
}

export function validateDatabaseNamespace(
  namespace: DatabaseNamespace,
): DatabaseNamespace {
  if (namespace.dialect === "postgres" && namespace.strategy === "schema") {
    return createDatabaseNamespace({
      dialect: "postgres",
      schema: namespace.schema,
    });
  }

  if (namespace.dialect === "mysql" && namespace.strategy === "database") {
    return createDatabaseNamespace({
      dialect: "mysql",
      database: namespace.database,
    });
  }

  if (namespace.dialect === "mysql" && namespace.strategy === "prefix") {
    return createDatabaseNamespace({
      dialect: "mysql",
      tablePrefix: namespace.tablePrefix,
    });
  }

  if (namespace.dialect === "sqlite" && namespace.strategy === "prefix") {
    return createDatabaseNamespace({
      dialect: "sqlite",
      tablePrefix: namespace.tablePrefix,
    });
  }

  throw new TypeError("Unsupported database namespace configuration");
}

export function namespaceTableName(
  namespace: DatabaseNamespace,
  baseTableName: string,
) {
  const validatedNamespace = validateDatabaseNamespace(namespace);
  const validatedTableName = validateIdentifier(baseTableName);
  const physicalTableName = validatedNamespace.strategy === "prefix"
    ? `${validatedNamespace.tablePrefix}${validatedTableName}`
    : validatedTableName;
  const maximumLength = validatedNamespace.dialect === "postgres"
    ? { characters: 63, dialectName: "PostgreSQL" }
    : validatedNamespace.dialect === "mysql"
      ? { characters: 64, dialectName: "MySQL" }
      : undefined;

  return validateIdentifier(physicalTableName, maximumLength);
}
