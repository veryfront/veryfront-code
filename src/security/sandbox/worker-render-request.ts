/**
 * Render request snapshots for the isolated worker control channel.
 *
 * @module security/sandbox/worker-render-request
 */

import type { PreparedWorkerModule, RenderSSRRequest } from "./worker-types.ts";
import { MAX_WORKER_REQUEST_ID_CHARS } from "./worker-types.ts";
import {
  arrayElement,
  compareStrings,
  consumeStringBudget,
  createNullPrototypeRecord,
  type DataRecord,
  defineDataProperty,
  freezeObject,
  invalidWorkerRequest,
  MAX_WORKER_RECORD_ENTRIES,
  MAX_WORKER_STRING_COLLECTION_UTF8_BYTES,
  MAX_WORKER_VALUE_CHARS,
  readDataProperty,
  readOptionalDataProperty,
  requireDenseArray,
  requirePlainDataRecord,
  requireRecordShape,
  requireString,
  snapshotStringArray,
  snapshotStringRecord,
  type StringSnapshotBudget,
} from "./worker-request-validation.ts";
import {
  MAX_WORKER_PATH_CHARS,
  MAX_WORKER_PROJECT_ENV_UTF8_BYTES,
  snapshotConsoleLevelMask,
  snapshotPreparedWorkerModule,
  snapshotProjectEnv,
} from "./worker-request-fields.ts";
import {
  snapshotRequiredSourceIntegrationPolicy,
  snapshotWorkerSkillCatalogField,
} from "./worker-policy-catalog.ts";
import { type DataSnapshotBudget, snapshotStructuredDataRecord } from "./worker-data-snapshot.ts";

// Capture primordials before any project module is imported.
const apply = Reflect.apply;
const arraySort = Array.prototype.sort;
const regexpExec = RegExp.prototype.exec;
const NativeArray = Array;
const NativeError = Error;
const NativeString = String;

const CANONICAL_DEPENDENCY_PINNING_CACHE_KEY_PATTERN = /^on:(0|[1-9a-z][0-9a-z]{0,12})$/;
const MAX_DEPENDENCY_PINNING_HASH = "3w5e11264sgsf";

function snapshotSSRDependencyPinning(
  request: DataRecord,
): Pick<
  RenderSSRRequest,
  "dependencyPinningCacheKey" | "dependencyPinningDependencies"
> {
  const cacheKeyField = readOptionalDataProperty(
    request,
    "dependencyPinningCacheKey",
  );
  const dependenciesField = readOptionalDataProperty(
    request,
    "dependencyPinningDependencies",
  );
  const rawCacheKey = cacheKeyField.present ? cacheKeyField.value : undefined;
  const rawDependencies = dependenciesField.present ? dependenciesField.value : undefined;

  if (rawCacheKey === undefined && rawDependencies === undefined) return {};
  const cacheKey = requireString(
    rawCacheKey,
    "dependencyPinningCacheKey",
    16,
    false,
  );
  if (cacheKey === "off") {
    if (rawDependencies !== undefined) {
      return invalidWorkerRequest("dependencyPinningDependencies");
    }
    return { dependencyPinningCacheKey: cacheKey };
  }

  const match = apply(
    regexpExec,
    CANONICAL_DEPENDENCY_PINNING_CACHE_KEY_PATTERN,
    [cacheKey],
  ) as RegExpExecArray | null;
  const hash = match?.[1];
  if (
    cacheKey === "on:unknown" ||
    cacheKey === "on:no-project" ||
    !hash ||
    (hash.length === MAX_DEPENDENCY_PINNING_HASH.length &&
      hash > MAX_DEPENDENCY_PINNING_HASH) ||
    rawDependencies === undefined
  ) {
    return invalidWorkerRequest("dependencyPinningCacheKey");
  }

  const { record, keys } = requirePlainDataRecord(
    rawDependencies,
    "dependencyPinningDependencies",
  );
  apply(arraySort, keys, [compareStrings]);
  const dependencies = createNullPrototypeRecord<string>();
  const budget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues: MAX_WORKER_RECORD_ENTRIES * 2,
    maxUtf8Bytes: MAX_WORKER_PROJECT_ENV_UTF8_BYTES,
  };
  for (let index = 0; index < keys.length; index++) {
    const name = requireString(
      keys[index],
      "dependencyPinningDependencies",
      MAX_WORKER_VALUE_CHARS,
      false,
    );
    const declaration = requireString(
      readDataProperty(record, name),
      "dependencyPinningDependencies",
    );
    consumeStringBudget(budget, name, "dependencyPinningDependencies");
    consumeStringBudget(
      budget,
      declaration,
      "dependencyPinningDependencies",
    );
    defineDataProperty(dependencies, name, declaration);
  }

  return {
    dependencyPinningCacheKey: cacheKey,
    dependencyPinningDependencies: freezeObject(dependencies),
  };
}

/**
 * The bundled worker renderer has one fixed React implementation. Until the
 * extension can select a renderer by canonical dependency snapshot, accepting
 * an enabled host snapshot would silently render with the wrong React graph.
 */
export function assertIsolatedSsrDependencySnapshotSupported(
  request: RenderSSRRequest,
): void {
  if (
    request.dependencyPinningCacheKey === undefined ||
    request.dependencyPinningCacheKey === "off"
  ) {
    return;
  }
  throw new NativeError(
    "Isolated SSR does not support enabled dependency snapshots",
  );
}

export function snapshotRenderWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
): RenderSSRRequest {
  const type = "render-ssr" as const;
  const sourceIntegrationPolicy = snapshotRequiredSourceIntegrationPolicy(
    envelope,
  );
  const request = requireRecordShape(
    cloned,
    [
      "type",
      "id",
      "pageModulePath",
      "layoutModulePaths",
      "pageProps",
      "layoutProps",
      "delivery",
      "sourceIntegrationPolicy",
    ],
    [
      "dependencyPinningCacheKey",
      "dependencyPinningDependencies",
      "pageModule",
      "layoutModules",
      "pageRender",
      "projectEnv",
      "skills",
      "consoleLevelMask",
      "renderMark",
    ],
    "payload",
  );
  const budget: DataSnapshotBudget = { nodes: 0, utf8Bytes: 0 };
  const layoutPathBudget: StringSnapshotBudget = {
    values: 0,
    utf8Bytes: 0,
    maxValues: MAX_WORKER_RECORD_ENTRIES,
    maxUtf8Bytes: MAX_WORKER_STRING_COLLECTION_UTF8_BYTES,
  };
  const layoutModulePaths = snapshotStringArray(
    readDataProperty(request, "layoutModulePaths"),
    "layoutModulePaths",
    MAX_WORKER_RECORD_ENTRIES,
    MAX_WORKER_PATH_CHARS,
    layoutPathBudget,
  );
  const rawLayoutProps = requireDenseArray(
    readDataProperty(request, "layoutProps"),
    "layoutProps",
    MAX_WORKER_RECORD_ENTRIES,
  );
  if (rawLayoutProps.length !== layoutModulePaths.length) {
    return invalidWorkerRequest("layoutProps");
  }
  const layoutProps = new NativeArray<Record<string, unknown>>(
    rawLayoutProps.length,
  );
  for (let index = 0; index < rawLayoutProps.length; index++) {
    defineDataProperty(
      layoutProps,
      NativeString(index),
      snapshotStructuredDataRecord(
        arrayElement(rawLayoutProps, index, "layoutProps"),
        budget,
      ),
    );
  }
  const delivery = readDataProperty(request, "delivery");
  if (delivery !== "string" && delivery !== "stream") {
    return invalidWorkerRequest("delivery");
  }
  const dependencyPinning = snapshotSSRDependencyPinning(request);
  const prepared = snapshotPreparedPageRender(request, layoutModulePaths.length, budget);
  const projectEnv = readOptionalDataProperty(request, "projectEnv");
  const renderMark = readOptionalDataProperty(request, "renderMark");
  return {
    type,
    id: requireString(
      readDataProperty(request, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    pageModulePath: requireString(
      readDataProperty(request, "pageModulePath"),
      "pageModulePath",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    layoutModulePaths,
    pageProps: snapshotStructuredDataRecord(
      readDataProperty(request, "pageProps"),
      budget,
    ),
    layoutProps,
    delivery,
    ...dependencyPinning,
    sourceIntegrationPolicy,
    ...prepared,
    ...(projectEnv.present ? { projectEnv: snapshotProjectEnv(projectEnv.value) } : {}),
    ...(renderMark.present
      ? {
        renderMark: requireString(
          renderMark.value,
          "renderMark",
          MAX_WORKER_REQUEST_ID_CHARS,
          false,
        ),
      }
      : {}),
    consoleLevelMask: snapshotConsoleLevelMask(request),
    ...snapshotWorkerSkillCatalogField(request),
  };
}

/** The prepared-module fields of a render request: all three or none. */
function snapshotPreparedPageRender(
  request: DataRecord,
  layoutCount: number,
  budget: DataSnapshotBudget,
): Pick<RenderSSRRequest, "pageModule" | "layoutModules" | "pageRender"> {
  const pageModule = readOptionalDataProperty(request, "pageModule");
  const layoutModules = readOptionalDataProperty(request, "layoutModules");
  const pageRender = readOptionalDataProperty(request, "pageRender");
  if (!pageModule.present && !layoutModules.present && !pageRender.present) return {};
  if (!pageModule.present || !layoutModules.present || !pageRender.present) {
    return invalidWorkerRequest("pageModule");
  }
  const rawLayouts = requireDenseArray(layoutModules.value, "layoutModules");
  if (rawLayouts.length !== layoutCount) return invalidWorkerRequest("layoutModules");
  const layouts = new NativeArray<PreparedWorkerModule>(rawLayouts.length);
  for (let index = 0; index < rawLayouts.length; index++) {
    defineDataProperty(
      layouts,
      NativeString(index),
      snapshotPreparedWorkerModule(arrayElement(rawLayouts, index, "layoutModules")),
    );
  }

  const render = requireRecordShape(
    pageRender.value,
    ["router", "pageContext"],
    ["nonce", "clientBoundaries"],
    "pageRender",
  );
  const router = requireRecordShape(
    readDataProperty(render, "router"),
    ["domain", "path", "pathname", "params", "query", "isPreview"],
    [],
    "pageRender.router",
  );
  const isPreview = readDataProperty(router, "isPreview");
  if (typeof isPreview !== "boolean") return invalidWorkerRequest("pageRender.router");
  const nonce = readOptionalDataProperty(render, "nonce");
  const clientBoundaries = readOptionalDataProperty(render, "clientBoundaries");
  if (clientBoundaries.present && typeof clientBoundaries.value !== "boolean") {
    return invalidWorkerRequest("pageRender.clientBoundaries");
  }
  return {
    pageModule: snapshotPreparedWorkerModule(pageModule.value),
    layoutModules: layouts,
    pageRender: {
      router: {
        domain: requireString(readDataProperty(router, "domain"), "pageRender.router"),
        path: requireString(readDataProperty(router, "path"), "pageRender.router"),
        pathname: requireString(readDataProperty(router, "pathname"), "pageRender.router"),
        params: snapshotStringRecord(
          readDataProperty(router, "params"),
          "pageRender.router",
          false,
        ),
        query: snapshotStringRecord(readDataProperty(router, "query"), "pageRender.router", false),
        isPreview,
      },
      pageContext: snapshotStructuredDataRecord(readDataProperty(render, "pageContext"), budget),
      ...(nonce.present ? { nonce: requireString(nonce.value, "pageRender.nonce", 256) } : {}),
      ...(clientBoundaries.present ? { clientBoundaries: clientBoundaries.value as boolean } : {}),
    },
  };
}
