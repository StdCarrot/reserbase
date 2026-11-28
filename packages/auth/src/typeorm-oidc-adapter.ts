import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import type { Adapter, AdapterFactory, AdapterPayload } from "oidc-provider";
import type { DataSource, Repository } from "typeorm";

import {
  prepareProtocolPayload,
  rehydrateProtocolPayload,
  type ProtectedProtocolField,
  type StoredProtocolRecord,
} from "./protocol-record.js";

const protocolProtectionGuardEntityName =
  "ReserbaseProtocolProtectionGuard";
const protocolRecordEntityName = "ReserbaseProtocolRecord";
const protocolProtectionGuardKey = "protocol-record-v1";
const maximumModelLength = 64;
const maximumIdentifierLength = 255;
const adapterDataSources = new WeakMap<Adapter, DataSource>();
const dataSourceWriteTails = new WeakMap<DataSource, Promise<void>>();
const protectionVersion = "v1";
const minimumProtectionKeyBytes = 32;

type ProtocolProtectionGuard = Readonly<{
  guardKey: string;
  protectionKeyId: string;
}>;

type ProtectionContext = Readonly<{
  encryptionKey: Buffer;
  lookupKey: Buffer;
  protectionKeyId: string;
}>;

type RecordEnvelope = Readonly<{
  version: typeof protectionVersion;
  identifier: string;
  sensitiveFields: readonly ProtectedProtocolField[];
}>;

function invalidKey(): never {
  throw new TypeError("Protocol record key is invalid.");
}

function isValidKey(value: unknown, maximumLength: number): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= maximumLength
  );
}

function validateKey(value: string, maximumLength: number) {
  if (!isValidKey(value, maximumLength)) {
    invalidKey();
  }
  return value;
}

function optionalIndexValue(value: unknown) {
  if (value === undefined) {
    return null;
  }
  if (
    typeof value !== "string"
    || value.length === 0
    || value.length > maximumIdentifierLength
  ) {
    throw new TypeError("Protocol record payload cannot be persisted.");
  }
  return value;
}

async function expiresAt(dataSource: DataSource, expiresIn: number) {
  if (expiresIn === undefined) {
    return null;
  }
  if (
    typeof expiresIn !== "number"
    || !Number.isSafeInteger(expiresIn)
    || expiresIn < 0
  ) {
    throw new TypeError("Protocol record expiry is invalid.");
  }
  try {
    const rows = await dataSource.query(
      'SELECT CURRENT_TIMESTAMP AS "currentTimestamp"',
    ) as Array<{ currentTimestamp?: unknown }>;
    const currentTimestamp = rows[0]?.currentTimestamp;
    const databaseTime = currentTimestamp instanceof Date
      ? currentTimestamp.getTime()
      : typeof currentTimestamp === "string"
        ? Date.parse(
            /(?:Z|[+-]\d\d:\d\d)$/u.test(currentTimestamp)
              ? currentTimestamp
              : `${currentTimestamp.replace(" ", "T")}Z`,
          )
        : Number.NaN;
    const expiry = new Date(databaseTime + (expiresIn * 1_000));
    if (Number.isNaN(expiry.getTime())) {
      persistenceFailure();
    }
    return expiry;
  } catch {
    persistenceFailure();
  }
}

function persistenceFailure(): never {
  throw new TypeError("Protocol persistence operation failed.");
}

function configurationFailure(): never {
  throw new TypeError("Protocol persistence configuration is invalid.");
}

function protectionConfigurationFailure(): never {
  throw new TypeError(
    "Protocol credential protection configuration is invalid.",
  );
}

function deriveKey(masterKey: Buffer, domain: string) {
  return createHmac("sha256", masterKey)
    .update(`reserbase:protocol-record:${protectionVersion}:${domain}`, "utf8")
    .digest();
}

function createProtectionContext(
  suppliedKey: Uint8Array,
): ProtectionContext {
  if (
    !(suppliedKey instanceof Uint8Array)
    || suppliedKey.byteLength < minimumProtectionKeyBytes
  ) {
    protectionConfigurationFailure();
  }

  const masterKey = Buffer.from(suppliedKey);
  const context = Object.freeze({
    encryptionKey: deriveKey(masterKey, "credential-encryption"),
    lookupKey: deriveKey(masterKey, "credential-lookup"),
    protectionKeyId: deriveKey(masterKey, "key-identifier")
      .toString("base64url"),
  });
  masterKey.fill(0);
  return context;
}

function framed(parts: readonly string[]) {
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const value = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.byteLength);
    buffers.push(length, value);
  }
  return Buffer.concat(buffers);
}

function lookupValue(
  context: ProtectionContext,
  model: string,
  purpose: "identifier" | "uid" | "user-code",
  value: string,
) {
  return createHmac("sha256", context.lookupKey)
    .update(framed([protectionVersion, model, purpose, value]))
    .digest("base64url");
}

function nullableAadValue(value: string | null) {
  return value === null ? ["null", ""] : ["value", value];
}

function payloadDigest(payload: string) {
  return createHash("sha256").update(payload, "utf8").digest("base64url");
}

function recordAad(record: Pick<
  StoredProtocolRecord,
  | "identifierKey"
  | "model"
  | "payload"
  | "protectionKeyId"
  | "uidKey"
  | "userCodeKey"
>) {
  return framed([
    protectionVersion,
    "record-envelope",
    record.model,
    record.identifierKey,
    ...nullableAadValue(record.userCodeKey),
    ...nullableAadValue(record.uidKey),
    record.protectionKeyId,
    payloadDigest(record.payload),
  ]);
}

function encodeEnvelope(
  context: ProtectionContext,
  record: Pick<
    StoredProtocolRecord,
    | "identifierKey"
    | "model"
    | "payload"
    | "protectionKeyId"
    | "uidKey"
    | "userCodeKey"
  >,
  envelope: RecordEnvelope,
) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", context.encryptionKey, nonce);
  cipher.setAAD(recordAad(record));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(envelope), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    protectionVersion,
    nonce.toString("base64url"),
    ciphertext.toString("base64url"),
    tag.toString("base64url"),
  ].join(".");
}

function decodeBase64Url(value: string, expectedBytes?: number) {
  if (!/^[A-Za-z0-9_-]*$/u.test(value)) {
    persistenceFailure();
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.toString("base64url") !== value
    || (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    persistenceFailure();
  }
  return decoded;
}

function parseEnvelope(value: string): RecordEnvelope {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      typeof parsed !== "object"
      || parsed === null
      || Array.isArray(parsed)
      || Reflect.ownKeys(parsed).length !== 3
      || !Object.hasOwn(parsed, "version")
      || !Object.hasOwn(parsed, "identifier")
      || !Object.hasOwn(parsed, "sensitiveFields")
    ) {
      persistenceFailure();
    }
    const candidate = parsed as Record<string, unknown>;
    if (
      candidate.version !== protectionVersion
      || typeof candidate.identifier !== "string"
      || !Array.isArray(candidate.sensitiveFields)
    ) {
      persistenceFailure();
    }
    return {
      version: protectionVersion,
      identifier: candidate.identifier,
      sensitiveFields:
        candidate.sensitiveFields as readonly ProtectedProtocolField[],
    };
  } catch {
    persistenceFailure();
  }
}

function decodeEnvelope(
  context: ProtectionContext,
  record: StoredProtocolRecord,
) {
  try {
    if (record.protectionKeyId !== context.protectionKeyId) {
      persistenceFailure();
    }
    const [version, encodedNonce, encodedCiphertext, encodedTag, extra] =
      record.recordEnvelope.split(".");
    if (
      version !== protectionVersion
      || encodedNonce === undefined
      || encodedCiphertext === undefined
      || encodedTag === undefined
      || extra !== undefined
    ) {
      persistenceFailure();
    }
    const nonce = decodeBase64Url(encodedNonce, 12);
    const ciphertext = decodeBase64Url(encodedCiphertext);
    const tag = decodeBase64Url(encodedTag, 16);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      context.encryptionKey,
      nonce,
    );
    decipher.setAAD(recordAad(record));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    return parseEnvelope(plaintext);
  } catch {
    persistenceFailure();
  }
}

function equalCredential(left: string, right: string) {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.byteLength === rightBytes.byteLength
    && timingSafeEqual(leftBytes, rightBytes);
}

function equalNullable(left: string | null, right: string | null) {
  return left === right;
}

function toAdapterPayload(
  record: StoredProtocolRecord,
  context: ProtectionContext,
  expectedIdentifier?: string,
  expectedUserCode?: string,
  expectedUid?: string,
) {
  try {
    const envelope = decodeEnvelope(context, record);
    const identifierKey = lookupValue(
      context,
      record.model,
      "identifier",
      envelope.identifier,
    );
    if (
      !equalCredential(identifierKey, record.identifierKey)
      || (
        expectedIdentifier !== undefined
        && !equalCredential(envelope.identifier, expectedIdentifier)
      )
    ) {
      persistenceFailure();
    }
    const payload = rehydrateProtocolPayload(
      record.payload,
      envelope.identifier,
      envelope.sensitiveFields,
    );
    const verified = prepareProtocolPayload(payload, envelope.identifier);
    const userCode = optionalIndexValue(verified.userCode);
    const uid = optionalIndexValue(verified.uid);
    const userCodeKey = userCode === null
      ? null
      : lookupValue(context, record.model, "user-code", userCode);
    const uidKey = uid === null
      ? null
      : lookupValue(context, record.model, "uid", uid);
    if (
      !equalNullable(userCodeKey, record.userCodeKey)
      || !equalNullable(uidKey, record.uidKey)
      || (
        expectedUserCode !== undefined
        && (userCode === null || !equalCredential(userCode, expectedUserCode))
      )
      || (
        expectedUid !== undefined
        && (uid === null || !equalCredential(uid, expectedUid))
      )
    ) {
      persistenceFailure();
    }
    return {
      ...payload,
      ...(record.consumedAt === null
        ? {}
        : { consumed: Math.floor(record.consumedAt.getTime() / 1_000) }),
    };
  } catch {
    persistenceFailure();
  }
}

async function withDataSourceWriteLock<T>(
  dataSource: DataSource,
  operation: () => Promise<T>,
) {
  const previous = dataSourceWriteTails.get(dataSource) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  dataSourceWriteTails.set(dataSource, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (dataSourceWriteTails.get(dataSource) === tail) {
      dataSourceWriteTails.delete(dataSource);
    }
  }
}

async function assertProtectionDomain(
  guardRepository: Repository<ProtocolProtectionGuard>,
  recordRepository: Repository<StoredProtocolRecord>,
  context: ProtectionContext,
) {
  try {
    const guard = await guardRepository.findOneBy({
      guardKey: protocolProtectionGuardKey,
    });
    if (guard === null) {
      if (await recordRepository.count() === 0) {
        return;
      }
      persistenceFailure();
    }
    if (guard.protectionKeyId !== context.protectionKeyId) {
      persistenceFailure();
    }
  } catch {
    persistenceFailure();
  }
}

async function writeWithProtectionDomain(
  dataSource: DataSource,
  context: ProtectionContext,
  record: StoredProtocolRecord,
  insertOnly: boolean,
) {
  await withDataSourceWriteLock(dataSource, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const queryRunner = dataSource.createQueryRunner();
      let transactionStarted = false;
      try {
        await queryRunner.connect();
        if (dataSource.options.type === "better-sqlite3") {
          await queryRunner.query("BEGIN IMMEDIATE");
        } else {
          await queryRunner.startTransaction("SERIALIZABLE");
        }
        transactionStarted = true;
        const guardRepository = queryRunner.manager.getRepository<
          ProtocolProtectionGuard
        >(protocolProtectionGuardEntityName);
        const recordRepository = queryRunner.manager.getRepository<
          StoredProtocolRecord
        >(protocolRecordEntityName);
        const existingGuard = await guardRepository.findOne({
          where: { guardKey: protocolProtectionGuardKey },
          ...(
            dataSource.options.type === "better-sqlite3"
              ? {}
              : { lock: { mode: "pessimistic_write" as const } }
          ),
        });
        if (existingGuard === null) {
          if (await recordRepository.count() !== 0) {
            persistenceFailure();
          }
          await guardRepository.insert({
            guardKey: protocolProtectionGuardKey,
            protectionKeyId: context.protectionKeyId,
          });
        } else if (existingGuard.protectionKeyId !== context.protectionKeyId) {
          persistenceFailure();
        }
        if (insertOnly) {
          const existing = await recordRepository.findOneBy({
            model: record.model,
            identifierKey: record.identifierKey,
          });
          if (existing === null) {
            await recordRepository.insert(record);
          } else if (JSON.stringify(toAdapterPayload(existing, context))
            !== JSON.stringify(toAdapterPayload(record, context))) {
            persistenceFailure();
          }
        } else {
          await recordRepository.upsert(record, ["model", "identifierKey"]);
        }
        if (dataSource.options.type === "better-sqlite3") {
          await queryRunner.query("COMMIT");
        } else {
          await queryRunner.commitTransaction();
        }
        transactionStarted = false;
        return;
      } catch {
        if (transactionStarted) {
          try {
            if (dataSource.options.type === "better-sqlite3") {
              await queryRunner.query("ROLLBACK");
            } else {
              await queryRunner.rollbackTransaction();
            }
          } catch {
            // The public failure remains independent of rollback diagnostics.
          }
        }
        if (attempt === 2) {
          persistenceFailure();
        }
      } finally {
        await queryRunner.release();
      }
    }
  });
}

async function mutateWithinProtectionDomain(
  dataSource: DataSource,
  context: ProtectionContext,
  mutation: (
    repository: Repository<StoredProtocolRecord>,
  ) => Promise<void>,
) {
  await withDataSourceWriteLock(dataSource, async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const queryRunner = dataSource.createQueryRunner();
      let transactionStarted = false;
      try {
        await queryRunner.connect();
        if (dataSource.options.type === "better-sqlite3") {
          await queryRunner.query("BEGIN IMMEDIATE");
        } else {
          await queryRunner.startTransaction("SERIALIZABLE");
        }
        transactionStarted = true;
        const guardRepository = queryRunner.manager.getRepository<
          ProtocolProtectionGuard
        >(protocolProtectionGuardEntityName);
        const recordRepository = queryRunner.manager.getRepository<
          StoredProtocolRecord
        >(protocolRecordEntityName);
        await assertProtectionDomain(
          guardRepository,
          recordRepository,
          context,
        );
        await mutation(recordRepository);
        if (dataSource.options.type === "better-sqlite3") {
          await queryRunner.query("COMMIT");
        } else {
          await queryRunner.commitTransaction();
        }
        transactionStarted = false;
        return;
      } catch {
        if (transactionStarted) {
          try {
            if (dataSource.options.type === "better-sqlite3") {
              await queryRunner.query("ROLLBACK");
            } else {
              await queryRunner.rollbackTransaction();
            }
          } catch {
            // The public failure remains independent of rollback diagnostics.
          }
        }
        if (attempt === 2) {
          persistenceFailure();
        }
      } finally {
        await queryRunner.release();
      }
    }
  });
}

async function findRecord(
  dataSource: DataSource,
  context: ProtectionContext,
  model: string,
  property: "identifierKey" | "userCodeKey" | "uidKey",
  value: string,
) {
  const runner = dataSource.createQueryRunner("master");
  try {
    const repository = runner.manager.getRepository<StoredProtocolRecord>(
      protocolRecordEntityName,
    );
    const guardRepository = runner.manager.getRepository<ProtocolProtectionGuard>(
      protocolProtectionGuardEntityName,
    );
    await assertProtectionDomain(guardRepository, repository, context);
    return await repository
      .createQueryBuilder("record")
      .where("record.model = :model", { model })
      .andWhere(`record.${property} = :value`, { value })
      .andWhere(
        "(record.expiresAt IS NULL OR record.expiresAt > CURRENT_TIMESTAMP)",
      )
      .getOne();
  } catch {
    persistenceFailure();
  } finally {
    await runner.release();
  }
}

function createAdapter(
  dataSource: DataSource,
  context: ProtectionContext,
  suppliedModel: string,
  insertOnly: boolean,
): Adapter {
  assertInitializedMetadata(dataSource);
  const model = validateKey(suppliedModel, maximumModelLength);
  const adapter: Adapter = Object.freeze({
    async upsert(id: string, suppliedPayload: AdapterPayload, expiresIn: number) {
      assertInitializedMetadata(dataSource);
      const identifier = validateKey(id, maximumIdentifierLength);
      const prepared = prepareProtocolPayload(suppliedPayload, identifier);
      const payload = prepared.payload;
      const userCode = optionalIndexValue(prepared.userCode);
      const uid = optionalIndexValue(prepared.uid);
      const recordBase = {
        model,
        identifierKey: lookupValue(
          context,
          model,
          "identifier",
          identifier,
        ),
        protectionKeyId: context.protectionKeyId,
        payload: prepared.serialized,
        grantId: optionalIndexValue(payload.grantId),
        userCodeKey: userCode === null
          ? null
          : lookupValue(context, model, "user-code", userCode),
        uidKey: uid === null
          ? null
          : lookupValue(context, model, "uid", uid),
        expiresAt: await expiresAt(dataSource, expiresIn),
        consumedAt: null,
      };
      const record: StoredProtocolRecord = {
        ...recordBase,
        recordEnvelope: encodeEnvelope(context, recordBase, {
          version: protectionVersion,
          identifier,
          sensitiveFields: prepared.sensitiveFields,
        }),
      };

      await writeWithProtectionDomain(dataSource, context, record, insertOnly);
    },
    async find(id: string) {
      assertInitializedMetadata(dataSource);
      if (!isValidKey(id, maximumIdentifierLength)) {
        return undefined;
      }
      const identifier = id;
      const record = await findRecord(
        dataSource,
        context,
        model,
        "identifierKey",
        lookupValue(context, model, "identifier", identifier),
      );
      return record === null
        ? undefined
        : toAdapterPayload(record, context, identifier);
    },
    async findByUserCode(userCode: string) {
      assertInitializedMetadata(dataSource);
      if (!isValidKey(userCode, maximumIdentifierLength)) {
        return undefined;
      }
      const validatedUserCode = userCode;
      const record = await findRecord(
        dataSource,
        context,
        model,
        "userCodeKey",
        lookupValue(context, model, "user-code", validatedUserCode),
      );
      return record === null
        ? undefined
        : toAdapterPayload(
            record,
            context,
            undefined,
            validatedUserCode,
          );
    },
    async findByUid(uid: string) {
      assertInitializedMetadata(dataSource);
      if (!isValidKey(uid, maximumIdentifierLength)) {
        return undefined;
      }
      const validatedUid = uid;
      const record = await findRecord(
        dataSource,
        context,
        model,
        "uidKey",
        lookupValue(context, model, "uid", validatedUid),
      );
      return record === null
        ? undefined
        : toAdapterPayload(
            record,
            context,
            undefined,
            undefined,
            validatedUid,
          );
    },
    async consume(id: string) {
      assertInitializedMetadata(dataSource);
      const identifier = validateKey(id, maximumIdentifierLength);
      await mutateWithinProtectionDomain(
        dataSource,
        context,
        async (transactionalRepository) => {
          const result = await transactionalRepository
            .createQueryBuilder()
            .update()
            .set({ consumedAt: () => "CURRENT_TIMESTAMP" })
            .where("model = :model AND identifierKey = :identifierKey", {
              model,
              identifierKey: lookupValue(
                context,
                model,
                "identifier",
                identifier,
              ),
            })
            .andWhere("consumedAt IS NULL")
            .andWhere("(expiresAt IS NULL OR expiresAt > CURRENT_TIMESTAMP)")
            .execute();
          if (result.affected !== 1) {
            persistenceFailure();
          }
        },
      );
    },
    async destroy(id: string) {
      assertInitializedMetadata(dataSource);
      const identifier = validateKey(id, maximumIdentifierLength);
      await mutateWithinProtectionDomain(
        dataSource,
        context,
        async (transactionalRepository) => {
          await transactionalRepository.delete({
            model,
            identifierKey: lookupValue(
              context,
              model,
              "identifier",
              identifier,
            ),
          });
        },
      );
    },
    async revokeByGrantId(grantId: string) {
      assertInitializedMetadata(dataSource);
      const validatedGrantId = validateKey(grantId, maximumIdentifierLength);
      await mutateWithinProtectionDomain(
        dataSource,
        context,
        async (transactionalRepository) => {
          await transactionalRepository.delete({ grantId: validatedGrantId });
        },
      );
    },
  });
  adapterDataSources.set(adapter, dataSource);
  return adapter;
}

function explicitEntityNames(dataSource: DataSource) {
  const entities = dataSource.options.entities;
  if (!Array.isArray(entities)) {
    return { counts: new Map<string, number>(), deferred: false };
  }
  const counts = new Map<string, number>();
  let deferred = false;
  for (const entity of entities) {
    if (typeof entity === "string") {
      deferred = true;
      continue;
    }
    if (typeof entity !== "object" || entity === null) {
      continue;
    }
    const options = (entity as { options?: { name?: unknown } }).options;
    if (typeof options?.name === "string") {
      counts.set(options.name, (counts.get(options.name) ?? 0) + 1);
    }
  }
  return { counts, deferred };
}

function hasRequiredMetadata(dataSource: DataSource) {
  const required = [
    protocolProtectionGuardEntityName,
    protocolRecordEntityName,
  ];
  if (dataSource.isInitialized) {
    return required.every((entityName) =>
      dataSource.entityMetadatas.filter(({ name }) => name === entityName)
        .length === 1
    );
  }
  const explicit = explicitEntityNames(dataSource);
  if (required.some((entityName) => (explicit.counts.get(entityName) ?? 0) > 1)) {
    return false;
  }
  return explicit.deferred
    || required.every((entityName) => explicit.counts.get(entityName) === 1);
}

function assertInitializedMetadata(dataSource: DataSource) {
  if (dataSource.isInitialized && !hasRequiredMetadata(dataSource)) {
    configurationFailure();
  }
}

export function createTypeormOidcAdapter(
  dataSource: DataSource,
  credentialProtectionKey: Uint8Array,
  options?: Readonly<{ insertOnly: boolean }>,
): AdapterFactory {
  if (!hasRequiredMetadata(dataSource)) {
    configurationFailure();
  }
  const context = createProtectionContext(credentialProtectionKey);
  return (model) => createAdapter(dataSource, context, model, options?.insertOnly ?? false);
}

export function protocolAdapterDataSource(adapter: Adapter) {
  return adapterDataSources.get(adapter);
}
