---
title: "veryfront/api"
description: "Typed REST API operations grouped by domain. Import a domain factory from `veryfront/api/projects`, `veryfront/api/runs-automation` or another domain module. Your host supplies the API transport."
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

export async function readProject(apiUrl: string, authToken: string, id: string) {
  const projects = createProjectsApi(createApiConfig({ apiUrl, authToken }));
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

### `veryfront/api/accounts-access`

```ts
import { createAccountsAccessApi } from "veryfront/api/accounts-access";
```

#### Functions

| Name                      | Description                                          | Source                                                                                               |
| ------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `createAccountsAccessApi` | Typed REST operations in the accounts-access domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/accounts-access.generated.ts) |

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

### `veryfront/api/chat`

```ts
import { createChatApi } from "veryfront/api/chat";
```

#### Functions

| Name            | Description                               | Source                                                                                    |
| --------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `createChatApi` | Typed REST operations in the chat domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/chat.generated.ts) |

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

### `veryfront/api/deploy`

```ts
import { createDeployApi } from "veryfront/api/deploy";
```

#### Functions

| Name              | Description                                 | Source                                                                                      |
| ----------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `createDeployApi` | Typed REST operations in the deploy domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/deploy.generated.ts) |

### `veryfront/api/integrations`

```ts
import { createIntegrationsApi } from "veryfront/api/integrations";
```

#### Functions

| Name                    | Description                                       | Source                                                                                            |
| ----------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `createIntegrationsApi` | Typed REST operations in the integrations domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/integrations.generated.ts) |

### `veryfront/api/observability`

```ts
import { createObservabilityApi } from "veryfront/api/observability";
```

#### Functions

| Name                     | Description                                        | Source                                                                                             |
| ------------------------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `createObservabilityApi` | Typed REST operations in the observability domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/observability.generated.ts) |

### `veryfront/api/projects`

```ts
import { createProjectsApi } from "veryfront/api/projects";
```

#### Functions

| Name                | Description                                   | Source                                                                                        |
| ------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `createProjectsApi` | Typed REST operations in the projects domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/projects.generated.ts) |

### `veryfront/api/runs-automation`

```ts
import { createRunsAutomationApi } from "veryfront/api/runs-automation";
```

#### Functions

| Name                      | Description                                          | Source                                                                                               |
| ------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `createRunsAutomationApi` | Typed REST operations in the runs-automation domain. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/api/runs-automation.generated.ts) |
