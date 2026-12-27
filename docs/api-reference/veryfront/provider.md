---
title: "veryfront/provider"
description: "Model provider registry and runtime resolution."
order: 29
status: stable
---

**Only these names are stable:** `clearModelProviders`, `getRegisteredModelProviders`, `hasModelProvider`, `ModelProviderFactory`, `ModelProviderRegistrationDisposer`, `ModelRuntime`, `registerModelProvider`, `resolveModel`. Every other name on this page can change or move in a minor release.

## Import

```ts
import {
  clearModelProviders,
  ensureModelReady,
  getRegisteredModelProviders,
  hasModelProvider,
  registerModelProvider,
  resolveModel,
} from "veryfront/provider";
```

## Examples

### Resolve a model

```ts
import { resolveModel } from "veryfront/provider";

const model = resolveModel("veryfront-cloud/openai/gpt-5.4-mini");
```

## API

### `registerModelProvider(name, factory)`

Register a custom model provider factory for the active project scope or application bootstrap.

**Returns:** `ModelProviderRegistrationDisposer`

### `resolveModel(modelString)`

Resolve a "provider/model" string to a framework-compatible model runtime.

**Returns:** `ModelRuntime`

### `hasModelProvider(name)`

Check whether a model provider is available in the current scope.

**Returns:** `boolean`

### `getRegisteredModelProviders()`

Get provider names available in the current scope.

**Returns:** `string[]`

### `clearModelProviders()`

Clear all registered model providers and reset lazy built-ins (for testing).

**Returns:** `void`

## Exports

### Components

| Name                               | Description                                                                                                                                                                                                                                                                | Source                                                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DEFAULT_VERYFRONT_CLOUD_MODEL_ID` | Short ID of the built-in default model. `resolveVeryfrontCloudModelId()` resolves a short ID only through a loaded served catalog. Where no catalog may have loaded, use `resolveVeryfrontCloudDefaultModelId()`, which returns the provider-qualified default either way. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `VERYFRONT_CLOUD_MODEL_PREFIX`     | Shared Veryfront Cloud model prefix value.                                                                                                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |

### Functions

| Name                                           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Source                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `clearModelProviders`                          | Clear all registered model providers and reset lazy built-ins (for testing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `ensureModelReady`                             | Eagerly verify that the resolved model's runtime is available.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `getRegisteredModelProviders`                  | Get provider names available in the current scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `getVeryfrontCloudProviderFromModelId`         | Return the Veryfront Cloud provider named by a model ID, including a provider this package does not list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `hasModelProvider`                             | Check whether a model provider is available in the current scope.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `loadVeryfrontCloudModelCatalog`               | Load the model catalog Veryfront Cloud serves, with the Veryfront Cloud credentials and project in effect, so model facts read synchronously afterward (thinking defaults, short aliases such as `opus`, the default model) come from it. Resolves to whether a catalog is available. Never throws. When a refresh fails, the last catalog loaded for these credentials stays in use. While none has loaded (no credentials, or no load has succeeded yet), reads use protocol defaults only: `resolveVeryfrontCloudModelId()` resolves no short alias and no model has a thinking default. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/shared.ts)        |
| `normalizeVeryfrontCloudModelId`               | Normalizes Veryfront Cloud model ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `registerModelProvider`                        | Register a custom model provider factory for the active project scope or application bootstrap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `resolveHostedVeryfrontCloudModelId`           | Prefix a model ID for a hosted run. Alias of `resolveVeryfrontCloudGatewayModelId`, with the same contract: call it only once Veryfront Cloud is the chosen backend, because it prefixes ANY well-formed provider segment, including providers this package does not list. Read that function's documentation before calling this one.                                                                                                                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveModel`                                 | Resolve a "provider/model" string to a framework-compatible model runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `resolveVeryfrontCloudDefaultModelId`          | Provider-qualified ID of the default model: the one the served catalog names once it is loaded, otherwise the built-in default.                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveVeryfrontCloudGatewayModelId`          | Prefix a model ID so it resolves through the Veryfront Cloud gateway, including a provider this package does not list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveVeryfrontCloudModelId`                 | Resolve a model ID or short alias to a provider-qualified model ID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveVeryfrontCloudModelThinking`           | Resolves Veryfront Cloud model thinking.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveVeryfrontCloudReasoningOption`         | Resolves provider-neutral runtime reasoning for a Veryfront Cloud model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `resolveVeryfrontCloudThinkingProviderOptions` | Options accepted by resolve Veryfront Cloud thinking provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `tryGetVeryfrontCloudProviderFromModelId`      | Return the Veryfront Cloud provider named by a model ID, including one this package does not list, or `undefined` when the ID names none.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |

### Types

| Name                                | Description                                                                                                                                                                                 | Source                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `ModelProviderFactory`              | Public API contract for model provider factory.                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `ModelProviderRegistrationDisposer` |                                                                                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts)                |
| `ModelRuntime`                      | Public API contract for model runtime.                                                                                                                                                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/types.ts)                         |
| `VeryfrontCloudModelId`             | A provider-qualified Veryfront Cloud model ID, for example `anthropic/claude-sonnet-4-6`. Any provider and model the platform serves fits, so a new model needs no release of this package. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `VeryfrontCloudModelThinkingConfig` | Configuration used by Veryfront Cloud model thinking.                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `VeryfrontCloudProviderId`          | A Veryfront Cloud provider ID: a listed provider, or any other well-formed provider string.                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
| `VeryfrontCloudRuntimeModelId`      | A model ID routed through Veryfront Cloud: `veryfront-cloud/<provider>/<model>`.                                                                                                            | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/veryfront-cloud/model-catalog.ts) |
