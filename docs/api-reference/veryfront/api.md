---
title: "veryfront/api"
description: "Typed REST API operations grouped by domain. Import a domain factory from `veryfront/api/projects`, `veryfront/api/execution` or another domain module. Your host supplies the API transport."
order: 3
status: stable
---

## Import

```ts
import { createApiConfig, readVeryfrontApiProblem } from "veryfront/api";
```

## Examples

```ts
import { createApiConfig } from "veryfront/api";
import { createProjectsApi } from "veryfront/api/projects";

export async function readProject(baseUrl: string, getToken: () => string, id: string) {
  const projects = createProjectsApi(createApiConfig({ baseUrl, getToken }));
  return await projects.getProject({ path: { project_reference: id } });
}
```

## Exports

### Functions

| Name                      | Description                                                              | Source                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `createApiConfig`         | Create canonical JSON and Response transports with no automatic retries. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `readVeryfrontApiProblem` | Read the server's problem details off an error this transport threw.     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/adapters/veryfront-api-transport.ts) |

### Types

| Name                  | Description                                                                                 | Source                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ApiArgs`             | Calls without required input accept no arguments.                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiConfig`           | Host-owned transports own credentials and origin and honor per-request onResponse decoding. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiInput`            | Contract-derived request parameters and body.                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiOptions`          | Options passed through to the host transport.                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiResult`           | JSON success bodies are typed; non-JSON operations return the caller-owned Response.        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `VeryfrontApiProblem` | The problem details the API returned with an error response (RFC 9457).                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/adapters/veryfront-api-transport.ts) |

## Deep imports

These import paths group focused functionality under this module. Each is a separate barrel; import only what you need.

### `veryfront/api/agents`

```ts
import { createAgentsApi } from "veryfront/api/agents";
```

#### Functions

| Name              | Description                                 | Source                                                                                      |
| ----------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `createAgentsApi` | Typed REST operations in the agents domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/agents.generated.ts) |

### `veryfront/api/ai-gateway`

```ts
import { createAiGatewayApi } from "veryfront/api/ai-gateway";
```

#### Functions

| Name                 | Description                                     | Source                                                                                          |
| -------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `createAiGatewayApi` | Typed REST operations in the ai-gateway domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/ai-gateway.generated.ts) |

### `veryfront/api/billing-usage`

```ts
import { createBillingUsageApi } from "veryfront/api/billing-usage";
```

#### Functions

| Name                    | Description                                        | Source                                                                                             |
| ----------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `createBillingUsageApi` | Typed REST operations in the billing-usage domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/billing-usage.generated.ts) |

### `veryfront/api/client`

```ts
import { callOperation, createApiConfig, readVeryfrontApiProblem } from "veryfront/api/client";
```

#### Functions

| Name                      | Description                                                                   | Source                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `callOperation`           | Construct contract requests; host transports own authentication and decoding. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `createApiConfig`         | Create canonical JSON and Response transports with no automatic retries.      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `readVeryfrontApiProblem` | Read the server's problem details off an error this transport threw.          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/adapters/veryfront-api-transport.ts) |

#### Types

| Name                  | Description                                                                                 | Source                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `ApiArgs`             | Calls without required input accept no arguments.                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiConfig`           | Host-owned transports own credentials and origin and honor per-request onResponse decoding. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiInput`            | Contract-derived request parameters and body.                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiOptions`          | Options passed through to the host transport.                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `ApiResult`           | JSON success bodies are typed; non-JSON operations return the caller-owned Response.        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/client.ts)                                |
| `VeryfrontApiProblem` | The problem details the API returned with an error response (RFC 9457).                     | [source](https://github.com/veryfront/veryfront-code/blob/main/src/platform/adapters/veryfront-api-transport.ts) |

### `veryfront/api/deployments`

```ts
import { createDeploymentsApi } from "veryfront/api/deployments";
```

#### Functions

| Name                   | Description                                      | Source                                                                                           |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `createDeploymentsApi` | Typed REST operations in the deployments domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/deployments.generated.ts) |

### `veryfront/api/evaluations`

```ts
import { createEvaluationsApi } from "veryfront/api/evaluations";
```

#### Functions

| Name                   | Description                                      | Source                                                                                           |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `createEvaluationsApi` | Typed REST operations in the evaluations domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/evaluations.generated.ts) |

### `veryfront/api/execution`

```ts
import { createExecutionApi } from "veryfront/api/execution";
```

#### Functions

| Name                 | Description                                    | Source                                                                                         |
| -------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `createExecutionApi` | Typed REST operations in the execution domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/execution.generated.ts) |

### `veryfront/api/identity-access`

```ts
import { createIdentityAccessApi } from "veryfront/api/identity-access";
```

Call `getApiKeySelf()` to read the calling key's metadata and effective scopes without its secret.
Pass `headers: { "idempotency-key": "<REQUEST_ID>" }` to `createApiKey` to identify a creation request.
Save the secret from the first response. A matching retry returns metadata only, so check for the
`key` field before reading it. Reusing the request ID with different input returns a 409 problem.

#### Functions

| Name                      | Description                                          | Source                                                                                               |
| ------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `createIdentityAccessApi` | Typed REST operations in the identity-access domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/identity-access.generated.ts) |

### `veryfront/api/integrations`

```ts
import { createIntegrationsApi } from "veryfront/api/integrations";
```

#### Functions

| Name                    | Description                                       | Source                                                                                            |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `createIntegrationsApi` | Typed REST operations in the integrations domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/integrations.generated.ts) |

### `veryfront/api/knowledge`

```ts
import { createKnowledgeApi } from "veryfront/api/knowledge";
```

#### Functions

| Name                 | Description                                    | Source                                                                                         |
| -------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `createKnowledgeApi` | Typed REST operations in the knowledge domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/knowledge.generated.ts) |

### `veryfront/api/mcp`

```ts
import { createMcpApi } from "veryfront/api/mcp";
```

#### Functions

| Name           | Description                              | Source                                                                                   |
| -------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `createMcpApi` | Typed REST operations in the mcp domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/mcp.generated.ts) |

### `veryfront/api/observability`

```ts
import { createObservabilityApi } from "veryfront/api/observability";
```

#### Functions

| Name                     | Description                                        | Source                                                                                             |
| ------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `createObservabilityApi` | Typed REST operations in the observability domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/observability.generated.ts) |

### `veryfront/api/platform`

```ts
import { createPlatformApi } from "veryfront/api/platform";
```

#### Functions

| Name                | Description                                   | Source                                                                                        |
| ------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `createPlatformApi` | Typed REST operations in the platform domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/platform.generated.ts) |

### `veryfront/api/projects`

```ts
import { createProjectsApi } from "veryfront/api/projects";
```

#### Functions

| Name                | Description                                   | Source                                                                                        |
| ------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `createProjectsApi` | Typed REST operations in the projects domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/projects.generated.ts) |

### `veryfront/api/runtime`

```ts
import { createRuntimeApi } from "veryfront/api/runtime";
```

#### Functions

| Name               | Description                                  | Source                                                                                       |
| ------------------ | -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `createRuntimeApi` | Typed REST operations in the runtime domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/runtime.generated.ts) |
