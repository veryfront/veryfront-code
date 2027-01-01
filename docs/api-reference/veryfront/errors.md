---
title: "veryfront/errors"
description: "Structured error system with slug-based registry, RFC 9457 HTTP problem details, error boundaries for HTTP and CLI, and user-friendly formatting."
order: 9
status: stable
---

## Import

```ts
import {
  createErrorResponse,
  createProblemResponse,
  defineError,
  errorToResponse,
  getErrorMessage,
  isVeryfrontError,
} from "veryfront/errors";
```

## Examples

### Define and create a structured framework error

```ts
import { defineError } from "veryfront/errors";

const INVALID_WIDGET = defineError({
  slug: "invalid-widget",
  category: "GENERAL",
  title: "Invalid widget",
  status: 400,
});
throw INVALID_WIDGET.create({ detail: "The widget id is malformed." });
```

## Exports

### Components

| Name                            | Description                                                                                                                                                                                                             | Source                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `AGENT_CONTEXT_WINDOW_EXCEEDED` | An assembled request estimate or output request exceeds a served limit.                                                                                                                                                 | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/agent.ts)   |
| `AGENT_ERROR`                   |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/agent.ts)   |
| `AGENT_NOT_FOUND`               |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/agent.ts)   |
| `AGENT_TIMEOUT`                 |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/agent.ts)   |
| `ALREADY_EXISTS`                | Writing would replace something that is already there.                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `AUTHENTICATION_REQUIRED`       |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `COST_LIMIT_EXCEEDED`           |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/agent.ts)   |
| `INPUT_VALIDATION_FAILED`       | HTTP request input validation failures (replaces ValidationError)                                                                                                                                                       | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `INVALID_ARGUMENT`              | A value the caller supplied is not acceptable: a CLI flag, a positional argument, a config field, or a function argument. Exit code 2 is the CLI's "invalid usage" code, so a script can tell a typo from a failed run. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `NETWORK_ERROR`                 |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/server.ts)  |
| `NOT_SUPPORTED`                 |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `PERMISSION_DENIED`             |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `PROBLEM_JSON_CONTENT_TYPE`     | Content-Type header for RFC 9457 responses                                                                                                                                                                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/http-error.ts)             |
| `RESOURCE_NOT_FOUND`            |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `SERVICE_OVERLOADED`            |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/server.ts)  |
| `TIMEOUT_ERROR`                 |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |
| `UNKNOWN_ERROR`                 |                                                                                                                                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry/general.ts) |

### Functions

| Name                    | Description                                                    | Source                                                                                        |
| ----------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `createErrorResponse`   | Create an RFC 9457 compliant error Response                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/http-error.ts)      |
| `createProblemResponse` | Create an RFC 9457 error Response from raw parameters          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/http-error.ts)      |
| `defineError`           | Define an error in the registry                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)           |
| `errorToResponse`       | Convert any error to an RFC 9457 Response                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/http-error.ts)      |
| `getErrorMessage`       | Extract error message from any error type                      | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/veryfront-error.ts) |
| `isVeryfrontError`      | Check if an error is a VeryfrontError with slug-based identity | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/http-error.ts)      |
| `retryWithBackoff`      |                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-handlers.ts)  |

### Classes

| Name             | Description                                          | Source                                                                              |
| ---------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `VeryfrontError` | Veryfront Error class with slug-based error identity | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts) |

### Types

| Name                      | Description                                                                                                                                                      | Source                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `ErrorCategory`           | Error categories for domain-based grouping and handling                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
| `ErrorCreateOptions`      | Options for creating an error instance                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
| `ErrorDefinition`         | Error definition for the registry                                                                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
| `ErrorSlug`               |                                                                                                                                                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-registry.ts) |
| `RegisteredError`         | Registered error with factory method                                                                                                                             | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
| `RetryWithBackoffOptions` | Options for `retryWithBackoff`. Every `attempt` value passed to `fn` and the hooks below is 0-based (first try = 0), including `wrapFinalError`'s `lastAttempt`. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/error-handlers.ts) |
| `RFC9457Response`         | RFC 9457 Problem Details response shape                                                                                                                          | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
| `VeryfrontErrorOptions`   | Options for VeryfrontError constructor                                                                                                                           | [source](https://github.com/veryfront/veryfront-code/blob/main/src/errors/types.ts)          |
