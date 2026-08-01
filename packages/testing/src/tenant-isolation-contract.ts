export type TenantIsolationChildFamilyName =
  | "scope"
  | "membership"
  | "resource"
  | "resource pool"
  | "service"
  | "offering"
  | "policy assignment"
  | "audit"
  | "idempotency";

export interface TenantIsolationObservation {
  readonly organizationId: string;
  readonly identifier: string;
  readonly marker?: string;
}

export interface TenantIsolationChildFamily<Fixture, Context> {
  readonly name: TenantIsolationChildFamilyName;
  readonly sharedIdentifier: string;
  readonly expectedMarkers?: readonly [string, string];
  readonly prepare: (fixture: Fixture) => Promise<void>;
  readonly read: (
    fixture: Fixture,
    context: Context,
  ) => Promise<TenantIsolationObservation | null>;
}

export interface TenantIsolationContractHarness<
  Fixture,
  Context extends Readonly<{ organizationId: string }>,
> {
  readonly name: string;
  readonly createFixture: () => Promise<Fixture>;
  readonly disposeFixture?: (fixture: Fixture) => Promise<void>;
  readonly contexts: (fixture: Fixture) => Readonly<{
    first: Context;
    second: Context;
    absent: Context;
  }>;
  readonly organizations: Readonly<{
    organizationIds: readonly [string, string];
    currentAdapter: (fixture: Fixture) => object;
    findCurrent: (
      fixture: Fixture,
      context: Context,
    ) => Promise<Readonly<{ organizationId: string }> | null>;
    findSystem: (
      fixture: Fixture,
      organizationId: string,
    ) => Promise<Readonly<{ organizationId: string }> | null>;
  }>;
  /**
   * Only organization-owned records belong here. System organizations,
   * installation-wide principals, and system-role assignments are global.
   */
  readonly childFamilies: readonly TenantIsolationChildFamily<Fixture, Context>[];
}

export interface TenantIsolationContractCase {
  readonly name: string;
  readonly run: () => Promise<void>;
}

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function withFixture<Fixture>(
  harness: Pick<
    TenantIsolationContractHarness<Fixture, Readonly<{ organizationId: string }>>,
    "createFixture" | "disposeFixture"
  >,
  operation: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const fixture = await harness.createFixture();
  try {
    await operation(fixture);
  } finally {
    await harness.disposeFixture?.(fixture);
  }
}

export function createTenantIsolationContractCases<
  Fixture,
  Context extends Readonly<{ organizationId: string }>,
>(
  harness: TenantIsolationContractHarness<Fixture, Context>,
): readonly TenantIsolationContractCase[] {
  invariant(harness.name.trim().length > 0, "Tenant isolation harness name is required.");
  const [firstOrganizationId, secondOrganizationId] =
    harness.organizations.organizationIds;
  invariant(
    firstOrganizationId !== secondOrganizationId,
    "Tenant isolation organization identifiers must be distinct.",
  );

  const familyNames = new Set<string>();
  for (const family of harness.childFamilies) {
    invariant(
      !familyNames.has(family.name),
      `Tenant isolation family ${family.name} is duplicated.`,
    );
    familyNames.add(family.name);
    invariant(
      family.sharedIdentifier.trim().length > 0,
      `Tenant isolation family ${family.name} requires a shared identifier.`,
    );
  }

  const cases: TenantIsolationContractCase[] = [
    {
      name: `${harness.name}: isolates the current organization root`,
      run: () => withFixture(harness, async (fixture) => {
        const contexts = harness.contexts(fixture);
        invariant(
          contexts.first.organizationId === firstOrganizationId,
          "The first trusted context does not match the first organization.",
        );
        invariant(
          contexts.second.organizationId === secondOrganizationId,
          "The second trusted context does not match the second organization.",
        );
        invariant(
          contexts.absent.organizationId !== firstOrganizationId
            && contexts.absent.organizationId !== secondOrganizationId,
          "The absent trusted context must name a different organization.",
        );

        const currentAdapter = harness.organizations.currentAdapter(fixture);
        invariant(
          !("findById" in currentAdapter),
          "The current organization adapter must not accept an organization identifier.",
        );

        const [first, second, absent] = await Promise.all([
          harness.organizations.findCurrent(fixture, contexts.first),
          harness.organizations.findCurrent(fixture, contexts.second),
          harness.organizations.findCurrent(fixture, contexts.absent),
        ]);
        invariant(
          first?.organizationId === firstOrganizationId,
          "The first current organization read crossed its trusted context.",
        );
        invariant(
          second?.organizationId === secondOrganizationId,
          "The second current organization read crossed its trusted context.",
        );
        invariant(
          absent === null,
          "An absent current organization must return null.",
        );
      }),
    },
    {
      name: `${harness.name}: keeps system organization access global`,
      run: () => withFixture(harness, async (fixture) => {
        const [first, second] = await Promise.all([
          harness.organizations.findSystem(fixture, firstOrganizationId),
          harness.organizations.findSystem(fixture, secondOrganizationId),
        ]);
        invariant(
          first?.organizationId === firstOrganizationId,
          "The system adapter did not return the first organization root.",
        );
        invariant(
          second?.organizationId === secondOrganizationId,
          "The system adapter did not return the second organization root.",
        );
      }),
    },
  ];

  for (const family of harness.childFamilies) {
    cases.push({
      name: `${harness.name}: isolates the ${family.name} family`,
      run: () => withFixture(harness, async (fixture) => {
        const contexts = harness.contexts(fixture);
        await family.prepare(fixture);
        const [first, second] = await Promise.all([
          family.read(fixture, contexts.first),
          family.read(fixture, contexts.second),
        ]);
        invariant(
          first?.organizationId === firstOrganizationId,
          `The ${family.name} read crossed the first trusted organization.`,
        );
        invariant(
          second?.organizationId === secondOrganizationId,
          `The ${family.name} read crossed the second trusted organization.`,
        );
        invariant(
          first.identifier === family.sharedIdentifier
            && second.identifier === family.sharedIdentifier,
          `The ${family.name} family did not reuse the expected child identifier.`,
        );
        if (family.expectedMarkers !== undefined) {
          invariant(
            first.marker === family.expectedMarkers[0]
              && second.marker === family.expectedMarkers[1],
            `The ${family.name} family returned another organization's value.`,
          );
        }
      }),
    });
  }

  return Object.freeze(cases.map((entry) => Object.freeze(entry)));
}
