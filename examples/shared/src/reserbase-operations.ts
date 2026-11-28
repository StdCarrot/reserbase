import {
  createExternalIdentityService,
  type DefaultIdentityService,
  type ExchangeCredentialService,
  type OAuthManagementStore,
} from "@reserbase/auth";
import {
  resolveInheritedPolicy,
  type TrustedOrganizationContext,
  type WebhookSecretStore,
} from "@reserbase/core";
import {
  CORE_OPERATION_IDS,
  createAuditQueryService,
  createAuthorizedCoreOperationServices,
  createBookingQueryService,
  createBookingSeriesService,
  createBookingService,
  createCatalogService,
  createCredentialOperationServices,
  createCurrentOrganizationService,
  createDeliveryAdministrationOperationServices,
  createIdentityOperationServices,
  createIdempotencyService,
  createMembershipService,
  createOAuthManagementOperationServices,
  createOccurrenceService,
  createOrganizationMutationSupport,
  createPaymentSagaService,
  createPolicyService,
  createPublicAuthorizationService,
  createPublicMutationExecutor,
  createScheduleAvailabilityService,
  createScopeService,
  createSystemAuditService,
  createSystemOrganizationService,
  createWaitlistService,
  createWaitlistPromotionService,
  createWebhookSubscriptionOperationServices,
  createWebhookTestEnqueuer,
  operationResult,
  type AuthorizedCoreOperationServices,
  type CoreOperationServiceFamilies,
  type CoreOperationServices,
  type ProviderStateView,
  type PublicAuthorizationService,
  type PublicBookingCreationPreparation,
} from "@reserbase/server";
import {
  createTypeOrmAuditRepository,
  createTypeOrmIdempotencyRepository,
  createTypeOrmNotificationRepository,
  createTypeOrmPublicAuditQueryRepository,
  createTypeOrmPublicAuthorizationStateRepository,
  createTypeOrmPublicBookingQueryRepository,
  createTypeOrmPublicCatalogRepository,
  createTypeOrmPublicOccurrenceRepository,
  createTypeOrmPublicScheduleAvailabilityRepository,
  createTypeOrmPublicWaitlistQueryRepository,
  createTypeOrmPublicTenancyRepositories,
  createTypeOrmScheduleRepository,
  createTypeOrmSystemAuditRepository,
  createTypeOrmSystemIdempotencyRepository,
  createTypeOrmTenancyRepositories,
  createTypeOrmWaitlistRepository,
  createTypeOrmWebhookRepository,
  createTypeOrmOutboxRepository,
  readDatabaseTime,
} from "@reserbase/typeorm";
import type { DataSource } from "typeorm";

import {
  findReferenceDeliveryOnboardingRecovery,
  provisionReferenceDeliveryServiceAuthority,
} from "./delivery-service-principal.js";

export interface ReferenceOperationCompositionConfig {
  readonly credentialProtectionKey: Uint8Array;
  readonly dataSource: DataSource;
  readonly identity: DefaultIdentityService;
  readonly webhookSecrets: WebhookSecretStore;
  readonly calendarBasePath?: string;
  readonly preparePublicCreation?: PublicBookingCreationPreparation;
  readonly expiredHoldActorPrincipalId?: string;
  initializeDataSource(): Promise<DataSource>;
  resolveExchangeCredentials(): Promise<ExchangeCredentialService>;
  resolveOAuthManagement(): Promise<OAuthManagementStore>;
  resolveProviderStates(): Promise<readonly ProviderStateView[]>;
}

export function requireReferenceOperationBindings(
  actual: CoreOperationServices,
  expected: CoreOperationServices,
): CoreOperationServices {
  for (const operationId of CORE_OPERATION_IDS) {
    if (actual[operationId] !== expected[operationId]) {
      throw new TypeError(
        `Reference operation ${operationId} is not bound to its owning service.`,
      );
    }
  }
  return actual;
}

type ReferenceOperationFamily = keyof CoreOperationServiceFamilies;
type ReferenceOperationFamilyService = Readonly<Record<
  string,
  (...arguments_: never[]) => Promise<unknown>
>>;

function retryableSingleFlight<T>(initialize: () => Promise<T>) {
  let current: Promise<T> | undefined;
  return () => {
    if (current !== undefined) return current;
    const pending = Promise.resolve().then(initialize);
    current = pending;
    void pending.catch(() => {
      if (current === pending) current = undefined;
    });
    return pending;
  };
}

function lazyResolvedService<T extends object>(
  resolve: () => Promise<T>,
): T {
  const methods = new Map<PropertyKey, (...arguments_: unknown[]) => unknown>();
  return new Proxy(Object.create(null) as T, {
    get(_target, property) {
      if (property === "then") return undefined;
      let method = methods.get(property);
      if (method === undefined) {
        method = async (...arguments_: unknown[]) => {
          const service = await resolve();
          const member = Reflect.get(service, property) as unknown;
          if (typeof member !== "function") {
            throw new TypeError("Lazy reference service member is invalid.");
          }
          return Reflect.apply(member, service, arguments_);
        };
        methods.set(property, method);
      }
      return method;
    },
  });
}

export function createLazyAuthorizedOperationServices(config: Readonly<{
  initializeAuthorization(): Promise<PublicAuthorizationService>;
  initializeFamily(
    family: ReferenceOperationFamily,
  ): Promise<ReferenceOperationFamilyService>;
}>): AuthorizedCoreOperationServices {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.initializeAuthorization !== "function"
    || typeof config.initializeFamily !== "function"
  ) {
    throw new TypeError("Lazy reference operation composition is invalid.");
  }
  const resolveAuthorization = retryableSingleFlight(
    config.initializeAuthorization,
  );
  const familyResolvers = new Map<
    ReferenceOperationFamily,
    () => Promise<ReferenceOperationFamilyService>
  >();
  const resolveFamily = (family: ReferenceOperationFamily) => {
    let resolve = familyResolvers.get(family);
    if (resolve === undefined) {
      resolve = retryableSingleFlight(() => config.initializeFamily(family));
      familyResolvers.set(family, resolve);
    }
    return resolve();
  };
  const services = Object.freeze(Object.fromEntries(
    CORE_OPERATION_IDS.map((operationId) => {
      const separator = operationId.indexOf(".");
      const family = operationId.slice(
        0,
        separator,
      ) as ReferenceOperationFamily;
      const method = operationId.slice(separator + 1);
      return [
        operationId,
        async (...arguments_: never[]) => {
          const service = await resolveFamily(family);
          const handler = service[method];
          if (typeof handler !== "function") {
            throw new TypeError(
              `Reference ${family} operation family is incomplete.`,
            );
          }
          return handler(...arguments_);
        },
      ];
    }),
  )) as unknown as CoreOperationServices;
  return createAuthorizedCoreOperationServices({
    authorization: Object.freeze({
      async authorize(
        ...arguments_: Parameters<PublicAuthorizationService["authorize"]>
      ) {
        return (await resolveAuthorization()).authorize(...arguments_);
      },
    }),
    services,
  });
}

function createExternalIdentityManagement(
  dataSource: DataSource,
  credentialProtectionKey: Uint8Array,
) {
  return createExternalIdentityService({
    credentialProtectionKey,
    dataSource,
  });
}

async function requireInitializedDataSource(
  config: ReferenceOperationCompositionConfig,
): Promise<DataSource> {
  const initializedDataSource = await config.initializeDataSource();
  if (
    initializedDataSource !== config.dataSource
    || !config.dataSource.isInitialized
  ) {
    throw new TypeError(
      "Reference operation composition requires its initialized DataSource.",
    );
  }
  return config.dataSource;
}

function asFamilyService(service: object): ReferenceOperationFamilyService {
  return service as ReferenceOperationFamilyService;
}

function createReferenceOperationFamilyComposer(
  config: ReferenceOperationCompositionConfig,
) {
  const resolveSystemFoundation = retryableSingleFlight(async () => {
    const dataSource = await requireInitializedDataSource(config);
    const mutationExecutor = createPublicMutationExecutor({
      idempotency: createIdempotencyService({
        store: createTypeOrmSystemIdempotencyRepository(dataSource),
      }),
    });
    const audit = createSystemAuditService({
      store: createTypeOrmSystemAuditRepository(dataSource),
    });
    return Object.freeze({ audit, mutationExecutor });
  });
  const resolveOrganizationMutations = retryableSingleFlight(async () => {
    const dataSource = await requireInitializedDataSource(config);
    return createOrganizationMutationSupport({
      audit: createTypeOrmAuditRepository(dataSource),
      executor: createPublicMutationExecutor({
        idempotency: createIdempotencyService({
          store: createTypeOrmIdempotencyRepository(dataSource),
        }),
      }),
    });
  });
  const resolveIdentity = retryableSingleFlight(async () => {
    const system = await resolveSystemFoundation();
    return createIdentityOperationServices({
      audit: system.audit,
      identity: config.identity,
      mutationExecutor: system.mutationExecutor,
    });
  });
  const resolveOAuth = retryableSingleFlight(async () => {
    const dataSource = await requireInitializedDataSource(config);
    const system = await resolveSystemFoundation();
    const oauthManagement = await config.resolveOAuthManagement();
    return createOAuthManagementOperationServices({
      audit: system.audit,
      externalIdentities: createExternalIdentityManagement(
        dataSource,
        config.credentialProtectionKey,
      ),
      mutationExecutor: system.mutationExecutor,
      oauthClients: oauthManagement.oauthClients,
      signingKeys: oauthManagement.signingKeys,
    });
  });
  const resolveCredentials = retryableSingleFlight(async () => {
    const dataSource = await requireInitializedDataSource(config);
    return createCredentialOperationServices({
      audit: createTypeOrmAuditRepository(dataSource),
      credentials: lazyResolvedService(config.resolveExchangeCredentials),
      mutations: await resolveOrganizationMutations(),
    });
  });
  const resolvePayments = retryableSingleFlight(async () => (
    createPaymentSagaService({
      dataSource: await requireInitializedDataSource(config),
    })
  ));
  const resolveDeliveryAdministration = retryableSingleFlight(async () => {
    const dataSource = await requireInitializedDataSource(config);
    return createDeliveryAdministrationOperationServices({
      mutations: await resolveOrganizationMutations(),
      notifications: createTypeOrmNotificationRepository(dataSource),
      outbox: createTypeOrmOutboxRepository(dataSource),
      providerStates: await config.resolveProviderStates(),
    });
  });

  return async (
    family: ReferenceOperationFamily,
  ): Promise<ReferenceOperationFamilyService> => {
    const dataSource = await requireInitializedDataSource(config);
    const tenancy = createTypeOrmTenancyRepositories(dataSource);
    const publicTenancy = createTypeOrmPublicTenancyRepositories(dataSource);
    switch (family) {
      case "systemOrganization": {
        const system = await resolveSystemFoundation();
        const service = createSystemOrganizationService({
          audit: system.audit,
          mutationExecutor: system.mutationExecutor,
          mutations: tenancy.systemOrganizations,
          queries: publicTenancy.systemOrganizations,
        });
        return asFamilyService(Object.freeze({
          ...service,
          async create(...arguments_: Parameters<typeof service.create>) {
            const [scope, input] = arguments_;
            const { idempotencyKey: _, ...createInput } = input;
            const recovery = await findReferenceDeliveryOnboardingRecovery(
              dataSource,
              createInput,
            );
            const result = recovery === null
              ? await service.create(...arguments_)
              : await system.mutationExecutor.execute(scope, {
                  operationId: "systemOrganization.create",
                  idempotencyKey: input.idempotencyKey,
                  requestValue: createInput,
                  async run() {
                    return { category: "CREATED", payload: recovery };
                  },
                });
            const payload = result.payload;
            const organizationId = (
              typeof payload !== "object"
              || payload === null
              || Array.isArray(payload)
            )
              ? undefined
              : (payload as Readonly<Record<string, unknown>>).organizationId;
            if (typeof organizationId !== "string") {
              throw new TypeError(
                "Reference organization onboarding returned an invalid result.",
              );
            }
            await provisionReferenceDeliveryServiceAuthority(
              dataSource,
              organizationId,
              scope,
            );
            return result;
          },
        }));
      }
      case "organization":
        return asFamilyService(createCurrentOrganizationService({
          mutationSupport: await resolveOrganizationMutations(),
          mutations: tenancy.currentOrganization,
          queries: publicTenancy.currentOrganization,
        }));
      case "scope":
        return asFamilyService(createScopeService({
          hierarchy: tenancy.scopeHierarchy,
          mutationSupport: await resolveOrganizationMutations(),
          queries: publicTenancy.scopes,
          records: tenancy.scopes,
        }));
      case "membership":
        return asFamilyService(createMembershipService({
          mutationSupport: await resolveOrganizationMutations(),
          mutations: tenancy.memberships,
          queries: publicTenancy.memberships,
        }));
      case "resource":
      case "resourcePool":
      case "service":
      case "serviceOffering": {
        const catalog = createCatalogService({
          mutationSupport: await resolveOrganizationMutations(),
          queries: createTypeOrmPublicCatalogRepository(dataSource),
          resources: lazyResolvedService(async () => tenancy.resources),
          resourcePools: lazyResolvedService(async () => tenancy.resourcePools),
          services: lazyResolvedService(async () => tenancy.services),
          serviceOfferings: lazyResolvedService(async () => (
            tenancy.serviceOfferings
          )),
        });
        return asFamilyService(catalog[family]);
      }
      case "policy": {
        const assignments = tenancy.policyAssignments;
        const mutations = createPolicyService({
          mutationSupport: await resolveOrganizationMutations(),
          mutations: assignments,
          queries: {
            async readResolved() {
              throw new TypeError(
                "Policy queries require the trusted request context.",
              );
            },
          },
        });
        return asFamilyService(Object.freeze({
          async readResolved(
            context: TrustedOrganizationContext,
            input: Parameters<typeof assignments.loadResolutionInput>[1],
          ) {
            return operationResult(
              "VALUE",
              resolveInheritedPolicy(
                await assignments.loadResolutionInput(context, input),
              ),
            );
          },
          putOverride: mutations.putOverride,
          removeOverride: mutations.removeOverride,
        }));
      }
      case "schedule":
      case "availability": {
        const scheduleAvailability = createScheduleAvailabilityService({
          mutationSupport: await resolveOrganizationMutations(),
          mutations: createTypeOrmScheduleRepository(dataSource),
          queries: createTypeOrmPublicScheduleAvailabilityRepository(dataSource),
        });
        return asFamilyService(scheduleAvailability[family]);
      }
      case "occurrence":
        return asFamilyService(createOccurrenceService({
          mutationSupport: await resolveOrganizationMutations(),
          repository: createTypeOrmPublicOccurrenceRepository(dataSource),
        }));
      case "booking": {
        const queries = createBookingQueryService({
          repository: createTypeOrmPublicBookingQueryRepository(dataSource),
        });
        const mutations = createBookingService({
          dataSource,
          calendarBasePath: config.calendarBasePath,
          preparePublicCreation: config.preparePublicCreation,
          expiredHoldActorPrincipalId: config.expiredHoldActorPrincipalId,
        });
        return asFamilyService(Object.freeze({
          list: queries.list,
          read: queries.read,
          create: mutations.createPublic,
          approve: mutations.approvePublic,
          reject: mutations.rejectPublic,
          assign: mutations.assignPublic,
          reassign: mutations.reassignPublic,
          reschedule: mutations.reschedulePublic,
          changePartySize: mutations.changePartySizePublic,
          cancel: mutations.cancelPublic,
          complete: mutations.completePublic,
          markNoShow: mutations.markNoShowPublic,
        }));
      }
      case "bookingSeries": {
        const queries = createBookingQueryService({
          repository: createTypeOrmPublicBookingQueryRepository(dataSource),
        });
        const mutations = createBookingSeriesService({
          dataSource,
          preparePublicCreation: config.preparePublicCreation,
          calendarBasePath: config.calendarBasePath,
          expiredHoldActorPrincipalId: config.expiredHoldActorPrincipalId,
        });
        return asFamilyService(Object.freeze({
          read: queries.readSeries,
          create: mutations.createPublic,
          editOccurrence: mutations.editOccurrencePublic,
          splitForward: mutations.splitForwardPublic,
          editWhole: mutations.editWholePublic,
        }));
      }
      case "waitlist":
        return asFamilyService(createWaitlistService({
          async databaseTime() {
            return (await readDatabaseTime(dataSource.manager)).toISOString();
          },
          mutationSupport: await resolveOrganizationMutations(),
          mutations: createTypeOrmWaitlistRepository(dataSource),
          promotion: createWaitlistPromotionService({
            dataSource,
            preparePublicCreation: config.preparePublicCreation,
          }),
          queries: createTypeOrmPublicWaitlistQueryRepository(dataSource),
        }));
      case "webhookSubscription":
        return asFamilyService(createWebhookSubscriptionOperationServices({
          audit: createTypeOrmAuditRepository(dataSource),
          mutations: await resolveOrganizationMutations(),
          repository: createTypeOrmWebhookRepository(dataSource),
          secrets: config.webhookSecrets,
          tests: createWebhookTestEnqueuer({
            outbox: createTypeOrmOutboxRepository(dataSource),
          }),
        }).webhookSubscription);
      case "paymentIntent":
      case "refundIntent":
        return asFamilyService((await resolvePayments())[family]);
      case "notificationTemplate":
      case "providerState":
      case "deadLetter":
        return asFamilyService((await resolveDeliveryAdministration())[family]);
      case "audit":
        return asFamilyService(createAuditQueryService({
          repository: createTypeOrmPublicAuditQueryRepository(dataSource),
        }));
      case "user":
      case "authSession":
      case "multiFactor":
        return asFamilyService((await resolveIdentity())[family]);
      case "oauthClient":
      case "signingKey":
      case "externalIdentity":
        return asFamilyService((await resolveOAuth())[family]);
      case "apiCredential":
      case "applicationPassword":
        return asFamilyService((await resolveCredentials())[family]);
      default: {
        const unsupportedFamily: never = family;
        throw new TypeError(
          `Reference operation family ${String(unsupportedFamily)} is invalid.`,
        );
      }
    }
  };
}

export function createReferenceOperationServices(
  config: ReferenceOperationCompositionConfig,
): AuthorizedCoreOperationServices {
  if (
    typeof config !== "object"
    || config === null
    || typeof config.dataSource !== "object"
    || config.dataSource === null
    || !(config.credentialProtectionKey instanceof Uint8Array)
    || typeof config.identity !== "object"
    || config.identity === null
    || typeof config.webhookSecrets?.store !== "function"
    || typeof config.webhookSecrets?.resolve !== "function"
    || typeof config.webhookSecrets?.remove !== "function"
    || typeof config.initializeDataSource !== "function"
    || typeof config.resolveExchangeCredentials !== "function"
    || typeof config.resolveOAuthManagement !== "function"
    || typeof config.resolveProviderStates !== "function"
  ) {
    throw new TypeError("Reference operation composition is invalid.");
  }
  const initializeFamily = createReferenceOperationFamilyComposer(config);
  return createLazyAuthorizedOperationServices({
    async initializeAuthorization() {
      const initializedDataSource = await config.initializeDataSource();
      if (
        initializedDataSource !== config.dataSource
        || !config.dataSource.isInitialized
      ) {
        throw new TypeError(
          "Reference operation composition requires its initialized DataSource.",
        );
      }
      return createPublicAuthorizationService({
        state: createTypeOrmPublicAuthorizationStateRepository(
          config.dataSource,
        ),
      });
    },
    initializeFamily,
  });
}
