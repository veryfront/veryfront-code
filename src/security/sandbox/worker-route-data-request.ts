import {
  type DataFunctionSelection,
  type ExecuteAppRouteRequest,
  type ExecutePagesRouteRequest,
  type FetchDataRequest,
  type InspectApiRouteMethodsRequest,
  MAX_WORKER_REQUEST_ID_CHARS,
} from "./worker-types.ts";
import {
  type DataRecord,
  invalidWorkerRequest,
  readDataProperty,
  readOptionalDataProperty,
  requireRecordShape,
  requireString,
  snapshotOptionalString,
  snapshotStringRecord,
} from "./worker-request-validation.ts";
import {
  MAX_WORKER_PATH_CHARS,
  snapshotConsoleLevelMask,
  snapshotDataContext,
  snapshotPagesContext,
  snapshotPreparedWorkerModule,
  snapshotProjectEnv,
  snapshotSerializedRequest,
  snapshotWorkerApplicationIdentity,
} from "./worker-request-fields.ts";
import {
  snapshotRequiredSourceIntegrationPolicy,
  snapshotWorkerSkillCatalogField,
} from "./worker-policy-catalog.ts";

const NativeTypeError = TypeError;

function readRouteWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
  kind: "execute-app-route" | "execute-pages-route",
) {
  const sourceIntegrationPolicy = snapshotRequiredSourceIntegrationPolicy(
    envelope,
  );
  const request = requireRecordShape(
    cloned,
    kind === "execute-app-route"
      ? [
        "type",
        "id",
        "module",
        "modulePath",
        "method",
        "request",
        "params",
        "projectDir",
        "sourceIntegrationPolicy",
      ]
      : [
        "type",
        "id",
        "module",
        "modulePath",
        "method",
        "context",
        "projectDir",
        "sourceIntegrationPolicy",
      ],
    [
      "projectEnv",
      "applicationIdentity",
      "traceparent",
      "skills",
      "consoleLevelMask",
      "mcpDiscovery",
      ...(kind === "execute-pages-route" ? ["hostedFiles"] : []),
    ],
    "payload",
  );
  const applicationIdentity = readOptionalDataProperty(
    request,
    "applicationIdentity",
  );
  if (!applicationIdentity.present) {
    return invalidWorkerRequest("applicationIdentity");
  }
  return { request, sourceIntegrationPolicy, applicationIdentity };
}

function snapshotRouteWorkerRequestHead(request: DataRecord) {
  const mcpDiscovery = readOptionalDataProperty(request, "mcpDiscovery");
  if (mcpDiscovery.present && typeof mcpDiscovery.value !== "boolean") {
    return invalidWorkerRequest("mcpDiscovery");
  }
  return {
    ...(mcpDiscovery.present && mcpDiscovery.value === true ? { mcpDiscovery: true } : {}),
    consoleLevelMask: snapshotConsoleLevelMask(request),
    traceparent: readOptionalDataProperty(request, "traceparent").present
      ? requireString(readDataProperty(request, "traceparent"), "traceparent", 55, false)
      : undefined,
    id: requireString(
      readDataProperty(request, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    module: snapshotPreparedWorkerModule(
      readDataProperty(request, "module"),
    ),
    modulePath: requireString(
      readDataProperty(request, "modulePath"),
      "modulePath",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    method: requireString(
      readDataProperty(request, "method"),
      "method",
      64,
      false,
    ),
  };
}

export function snapshotAppRouteWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
): ExecuteAppRouteRequest {
  const type = "execute-app-route" as const;
  const { request, sourceIntegrationPolicy, applicationIdentity } = readRouteWorkerRequest(
    cloned,
    envelope,
    type,
  );
  return {
    type,
    ...snapshotRouteWorkerRequestHead(request),
    request: snapshotSerializedRequest(
      readDataProperty(request, "request"),
    ),
    params: snapshotStringRecord(
      readDataProperty(request, "params"),
      "params",
      false,
    ),
    projectDir: requireString(
      readDataProperty(request, "projectDir"),
      "projectDir",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    sourceIntegrationPolicy,
    projectEnv: snapshotProjectEnv(
      readOptionalDataProperty(request, "projectEnv").present
        ? readDataProperty(request, "projectEnv")
        : undefined,
    ),
    ...snapshotWorkerSkillCatalogField(request),
    applicationIdentity: snapshotWorkerApplicationIdentity(
      applicationIdentity.value,
    ),
  };
}

export function snapshotPagesRouteWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
): ExecutePagesRouteRequest {
  const type = "execute-pages-route" as const;
  const { request, sourceIntegrationPolicy, applicationIdentity } = readRouteWorkerRequest(
    cloned,
    envelope,
    type,
  );
  const hostedFiles = readOptionalDataProperty(request, "hostedFiles");
  if (hostedFiles.present && typeof hostedFiles.value !== "boolean") {
    return invalidWorkerRequest("hostedFiles");
  }
  return {
    type,
    ...snapshotRouteWorkerRequestHead(request),
    ...(hostedFiles.present && hostedFiles.value === true ? { hostedFiles: true } : {}),
    context: snapshotPagesContext(readDataProperty(request, "context")),
    projectDir: requireString(
      readDataProperty(request, "projectDir"),
      "projectDir",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    sourceIntegrationPolicy,
    projectEnv: snapshotProjectEnv(
      readOptionalDataProperty(request, "projectEnv").present
        ? readDataProperty(request, "projectEnv")
        : undefined,
    ),
    ...snapshotWorkerSkillCatalogField(request),
    applicationIdentity: snapshotWorkerApplicationIdentity(
      applicationIdentity.value,
    ),
  };
}

export function snapshotRouteMethodsWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
): InspectApiRouteMethodsRequest {
  const type = "inspect-api-route-methods" as const;
  const sourceIntegrationPolicy = snapshotRequiredSourceIntegrationPolicy(
    envelope,
  );
  const request = requireRecordShape(
    cloned,
    [
      "type",
      "id",
      "module",
      "modulePath",
      "projectDir",
      "sourceIntegrationPolicy",
    ],
    ["requestedMethod", "includeFrameworkOptions", "projectEnv", "skills", "consoleLevelMask"],
    "payload",
  );
  return {
    type,
    id: requireString(
      readDataProperty(request, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    module: snapshotPreparedWorkerModule(
      readDataProperty(request, "module"),
    ),
    modulePath: requireString(
      readDataProperty(request, "modulePath"),
      "modulePath",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    consoleLevelMask: snapshotConsoleLevelMask(request),
    requestedMethod: snapshotOptionalString(
      request,
      "requestedMethod",
      64,
    ),
    includeFrameworkOptions: (() => {
      const field = readOptionalDataProperty(request, "includeFrameworkOptions");
      if (!field.present) return undefined;
      if (typeof field.value !== "boolean") {
        throw new NativeTypeError(
          "Invalid worker request includeFrameworkOptions",
        );
      }
      return field.value;
    })(),
    projectDir: requireString(
      readDataProperty(request, "projectDir"),
      "projectDir",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    sourceIntegrationPolicy,
    projectEnv: snapshotProjectEnv(
      readOptionalDataProperty(request, "projectEnv").present
        ? readDataProperty(request, "projectEnv")
        : undefined,
    ),
    ...snapshotWorkerSkillCatalogField(request),
  };
}

export function snapshotFetchDataWorkerRequest(
  cloned: unknown,
  envelope: DataRecord,
): FetchDataRequest {
  const type = "fetch-data" as const;
  const sourceIntegrationPolicy = snapshotRequiredSourceIntegrationPolicy(
    envelope,
  );
  const request = requireRecordShape(
    cloned,
    [
      "type",
      "id",
      "modulePath",
      "context",
      "sourceIntegrationPolicy",
    ],
    ["projectEnv", "module", "select", "skills", "consoleLevelMask"],
    "payload",
  );
  const moduleField = readOptionalDataProperty(request, "module");
  const selectField = readOptionalDataProperty(request, "select");
  let select: DataFunctionSelection | undefined;
  if (selectField.present) {
    if (
      selectField.value !== "server-preferred" &&
      selectField.value !== "static-preferred" &&
      selectField.value !== "static-only"
    ) {
      return invalidWorkerRequest("select");
    }
    select = selectField.value;
  }
  return {
    type,
    consoleLevelMask: snapshotConsoleLevelMask(request),
    id: requireString(
      readDataProperty(request, "id"),
      "id",
      MAX_WORKER_REQUEST_ID_CHARS,
      false,
    ),
    modulePath: requireString(
      readDataProperty(request, "modulePath"),
      "modulePath",
      MAX_WORKER_PATH_CHARS,
      false,
    ),
    ...(moduleField.present ? { module: snapshotPreparedWorkerModule(moduleField.value) } : {}),
    ...(select ? { select } : {}),
    context: snapshotDataContext(readDataProperty(request, "context")),
    sourceIntegrationPolicy,
    projectEnv: snapshotProjectEnv(
      readOptionalDataProperty(request, "projectEnv").present
        ? readDataProperty(request, "projectEnv")
        : undefined,
    ),
    ...snapshotWorkerSkillCatalogField(request),
  };
}
