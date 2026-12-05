export interface DavStoredCalendarObject {
  readonly bookingId: string;
  readonly content: string;
  readonly etag: string;
  readonly href: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly sequence: number;
  readonly uid: string;
  readonly updatedAt: Date;
}

export interface DavSyncChange {
  readonly deleted: boolean;
  readonly etag: string | null;
  readonly href: string;
  readonly sequence: number;
}

export interface DavCalendarStore {
  /** Bind projection persistence to the supplied booking transaction when supported. */
  withTransaction?(transaction: object): DavCalendarStore;
  withObjectLock<T>(
    input: Readonly<{
      href: string;
      organizationId: string;
      principalId: string;
    }>,
    operation: () => Promise<T>,
  ): Promise<T>;
  get(input: Readonly<{
    href: string;
    organizationId: string;
    principalId: string;
  }>): Promise<DavStoredCalendarObject | undefined>;
  list(input: Readonly<{
    organizationId: string;
    principalId: string;
  }>): Promise<readonly DavStoredCalendarObject[]>;
  put(input: Readonly<{
    expectedEtag: string | null;
    object: DavStoredCalendarObject;
  }>): Promise<DavStoredCalendarObject | undefined>;
  delete(input: Readonly<{
    expectedEtag: string;
    href: string;
    organizationId: string;
    principalId: string;
  }>): Promise<boolean>;
  changes(input: Readonly<{
    organizationId: string;
    principalId: string;
    since?: string;
    initial?: boolean;
  }>): Promise<Readonly<{
    changes: readonly DavSyncChange[];
    token: string;
  }>>;
}

const syncToken = /^urn:reserbase:sync:(0|[1-9]\d*)$/u;

function collectionKey(organizationId: string, principalId: string) {
  return `${organizationId}\0${principalId}`;
}

function objectKey(
  organizationId: string,
  principalId: string,
  href: string,
) {
  return `${collectionKey(organizationId, principalId)}\0${href}`;
}

function token(value: number) {
  return `urn:reserbase:sync:${value}`;
}

export function parseDavSyncToken(value: string | undefined) {
  if (value === undefined || value.length === 0) return 0;
  const match = syncToken.exec(value);
  if (match?.[1] === undefined) {
    throw new TypeError("CalDAV sync token is invalid.");
  }
  const parsed = Number(match[1]);
  if (!Number.isSafeInteger(parsed)) {
    throw new TypeError("CalDAV sync token is invalid.");
  }
  return parsed;
}

export function createMemoryCalendarStore(): DavCalendarStore {
  const objects = new Map<string, DavStoredCalendarObject>();
  const sequences = new Map<string, number>();
  const history = new Map<string, DavSyncChange[]>();
  const lockTails = new Map<string, Promise<void>>();

  function append(
    organizationId: string,
    principalId: string,
    change: Omit<DavSyncChange, "sequence">,
  ) {
    const key = collectionKey(organizationId, principalId);
    const sequence = (sequences.get(key) ?? 0) + 1;
    sequences.set(key, sequence);
    const changes = history.get(key) ?? [];
    changes.push(Object.freeze({ ...change, sequence }));
    history.set(key, changes);
  }

  return Object.freeze({
    async withObjectLock<T>(
      input: Parameters<DavCalendarStore["withObjectLock"]>[0],
      operation: () => Promise<T>,
    ) {
      const key = objectKey(
        input.organizationId,
        input.principalId,
        input.href,
      );
      const previous = lockTails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      lockTails.set(key, current);
      await previous;
      try {
        return await operation();
      } finally {
        release();
        if (lockTails.get(key) === current) lockTails.delete(key);
      }
    },

    async get(input: Parameters<DavCalendarStore["get"]>[0]) {
      return objects.get(objectKey(
        input.organizationId,
        input.principalId,
        input.href,
      ));
    },

    async list(input: Parameters<DavCalendarStore["list"]>[0]) {
      return Object.freeze([...objects.values()]
        .filter((object) => (
          object.organizationId === input.organizationId
          && object.principalId === input.principalId
        ))
        .sort((left, right) => left.href.localeCompare(right.href)));
    },

    async put(input: Parameters<DavCalendarStore["put"]>[0]) {
      const key = objectKey(
        input.object.organizationId,
        input.object.principalId,
        input.object.href,
      );
      const existing = objects.get(key);
      if (
        (input.expectedEtag === null && existing !== undefined)
        || (
          input.expectedEtag !== null
          && existing?.etag !== input.expectedEtag
        )
      ) {
        return undefined;
      }
      const object = Object.freeze({
        ...input.object,
        updatedAt: new Date(input.object.updatedAt),
      });
      objects.set(key, object);
      append(object.organizationId, object.principalId, {
        deleted: false,
        etag: object.etag,
        href: object.href,
      });
      return object;
    },

    async delete(input: Parameters<DavCalendarStore["delete"]>[0]) {
      const key = objectKey(
        input.organizationId,
        input.principalId,
        input.href,
      );
      const existing = objects.get(key);
      if (existing?.etag !== input.expectedEtag) return false;
      objects.delete(key);
      append(input.organizationId, input.principalId, {
        deleted: true,
        etag: null,
        href: input.href,
      });
      return true;
    },

    async changes(input: Parameters<DavCalendarStore["changes"]>[0]) {
      const since = parseDavSyncToken(input.since);
      const start = input.initial === true ? 0 : since;
      const key = collectionKey(input.organizationId, input.principalId);
      const current = sequences.get(key) ?? 0;
      if (since > current) {
        throw new TypeError("CalDAV sync token is ahead of the collection.");
      }
      const latest = new Map<string, DavSyncChange>();
      for (const change of history.get(key) ?? []) {
        if (change.sequence > start) latest.set(change.href, change);
      }
      return Object.freeze({
        changes: Object.freeze([...latest.values()]
          .filter((change) => input.initial !== true || !change.deleted)
          .sort((left, right) => left.sequence - right.sequence)),
        token: token(current),
      });
    },
  });
}
