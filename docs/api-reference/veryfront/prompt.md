---
title: "veryfront/prompt"
description: "Declare and register prompts exposable over MCP. `getPrompt` reads the local registry. To manage the prompts of a hosted project, use the prompts operations of the Veryfront API."
order: 28
status: stable
---

## Import

```ts
import { getAllPrompts, getPrompt, prompt, registerPrompt } from "veryfront/prompt";
```

## Examples

```ts
import { prompt } from "veryfront/prompt";

const summarize = prompt({
  id: "summarize",
  description: "Summarize text in a chosen style",
  content: "Summarize the following text in {style} style:\n\n{text}",
});

const content = await summarize.getContent({
  style: "technical",
  text: "The runtime loads tools before an agent step starts.",
});
```

## API

### `prompt(config)`

Create a typed prompt definition whose explicit id contains non-whitespace text.

**Returns:** `Prompt`

## Exports

### Functions

| Name             | Description                                                                      | Source                                                                                 |
| ---------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `getAllPrompts`  | Return the visible prompts as an ID-keyed snapshot.                              | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/registry.ts) |
| `getPrompt`      | Return a prompt from the current project scope.                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/registry.ts) |
| `prompt`         | Create a typed prompt definition whose explicit id contains non-whitespace text. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/factory.ts)  |
| `registerPrompt` | Register a prompt in the current project scope.                                  | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/registry.ts) |

### Types

| Name                  | Description                                                                                                                                                   | Source                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `Prompt`              | Public API contract for prompt.                                                                                                                               | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/types.ts)                 |
| `PromptArgument`      | Public MCP argument metadata for a prompt.                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/schemas/prompt.schema.ts) |
| `PromptConfig`        | Configuration used by prompt. An explicit id must contain non-whitespace text.                                                                                | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/schemas/prompt.schema.ts) |
| `PromptGenerateFn`    | Generate prompt content from interpolation variables.                                                                                                         | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/schemas/prompt.schema.ts) |
| `PromptMCPConfig`     | Public MCP exposure metadata for a prompt.                                                                                                                    | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/schemas/prompt.schema.ts) |
| `PromptRenderContext` | Cancellation and absolute-deadline controls for one prompt render. A deadline is enforced before work begins and after interpolation or generation completes. | [source](https://github.com/veryfront/veryfront-code/blob/main/src/prompt/schemas/prompt.schema.ts) |
