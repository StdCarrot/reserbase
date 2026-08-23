import type { ReserbaseInstance } from "@reserbase/core";

import { CORE_OPERATION_IDS } from "./operations/core-operation-catalog.js";
import type { AuthorizedCoreOperationServices } from "./operations/core-operation-services.js";

export interface ReserbaseDataSource {
  readonly isInitialized: boolean;
}

export interface ReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly davPath?: string;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
}

export interface ResolvedReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource = ReserbaseDataSource,
> {
  readonly core: ReserbaseInstance;
  readonly dataSource: TDataSource;
  readonly operations?: AuthorizedCoreOperationServices;
  readonly davPath: string;
  readonly decorateResponse?: (response: Response) => Response;
  readonly initializeDataSource?: () => Promise<TDataSource>;
}

const DEFAULT_DAV_PATH = "/reserbase/dav";
const DAV_PATH_BASE = new URL("https://reserbase.invalid/");

function invalidDavPath(): never {
  throw new TypeError(
    "The Reserbase DAV path must be a canonical absolute path without a trailing slash",
  );
}

function resolveDavPath(path: string | undefined) {
  const resolvedPath = path ?? DEFAULT_DAV_PATH;

  if (typeof resolvedPath !== "string") {
    invalidDavPath();
  }

  const parsedPath = new URL(resolvedPath, DAV_PATH_BASE);

  if (
    !resolvedPath.startsWith("/")
    || resolvedPath.length < 2
    || resolvedPath.endsWith("/")
    || resolvedPath.includes("//")
    || resolvedPath.includes("?")
    || resolvedPath.includes("#")
    || parsedPath.origin !== DAV_PATH_BASE.origin
    || parsedPath.pathname !== resolvedPath
    || parsedPath.search !== ""
    || parsedPath.hash !== ""
  ) {
    invalidDavPath();
  }

  return resolvedPath;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasCompleteOperations(
  value: unknown,
): value is AuthorizedCoreOperationServices {
  return isObject(value)
    && Object.keys(value).length === CORE_OPERATION_IDS.length
    && CORE_OPERATION_IDS.every((operationId) => (
      typeof value[operationId] === "function"
    ));
}

export function resolveReserbaseServerConfig<
  TDataSource extends ReserbaseDataSource,
>(
  config: ReserbaseServerConfig<TDataSource>,
): ResolvedReserbaseServerConfig<TDataSource> {
  if (
    !isObject(config)
    || !isObject(config.core)
    || typeof config.core.health !== "function"
    || typeof config.core.readiness !== "function"
    || typeof config.core.resolveRequestContext !== "function"
    || !isObject(config.dataSource)
    || typeof config.dataSource.isInitialized !== "boolean"
    || (
      config.operations !== undefined
      && !hasCompleteOperations(config.operations)
    )
    || (
      config.decorateResponse !== undefined
      && typeof config.decorateResponse !== "function"
    )
    || (
      config.initializeDataSource !== undefined
      && typeof config.initializeDataSource !== "function"
    )
  ) {
    throw new TypeError("Reserbase server configuration is invalid");
  }

  return Object.freeze({
    core: config.core,
    dataSource: config.dataSource,
    ...(config.operations === undefined
      ? {}
      : { operations: config.operations }),
    davPath: resolveDavPath(config.davPath),
    ...(config.decorateResponse === undefined
      ? {}
      : { decorateResponse: config.decorateResponse }),
    ...(config.initializeDataSource === undefined
      ? {}
      : { initializeDataSource: config.initializeDataSource }),
  });
}
