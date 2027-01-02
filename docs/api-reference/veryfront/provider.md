---
title: "veryfront/provider"
description: "Register model providers and resolve model IDs to runtimes."
order: 29
status: stable
---

## Import

```ts
import {
  clearModelProviders,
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

### Functions

| Name                          | Description                                                                                     | Source                                                                                         |
| ----------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `clearModelProviders`         | Clear all registered model providers and reset lazy built-ins (for testing).                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `getRegisteredModelProviders` | Get provider names available in the current scope.                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `hasModelProvider`            | Check whether a model provider is available in the current scope.                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `registerModelProvider`       | Register a custom model provider factory for the active project scope or application bootstrap. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `resolveModel`                | Resolve a "provider/model" string to a framework-compatible model runtime.                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |

### Types

| Name                                | Description                                     | Source                                                                                         |
| ----------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `ModelProviderFactory`              | Public API contract for model provider factory. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `ModelProviderRegistrationDisposer` |                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/model-registry.ts) |
| `ModelRuntime`                      | Public API contract for model runtime.          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/provider/types.ts)          |
