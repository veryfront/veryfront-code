---
title: "AI Gateway quickstart"
description: "Connect a coding harness or an AI SDK to the Veryfront Cloud AI Gateway with one snippet."
order: 140
---

Point a coding harness or an AI SDK at the Veryfront Cloud AI Gateway with a
Veryfront API key. Pick your tool below and copy its snippet. For agents defined
inside a Veryfront project, see [Providers](./providers.md) instead.

## Prerequisites

- Create a project API key under **Settings > API Keys** in Studio. Choose
  **Write** permission for inference. If you use a personal API key, have
  the project slug ready.

The snippets read the key from `VERYFRONT_API_KEY`:

```bash
export VERYFRONT_API_KEY="<API_KEY>"
```

## Base URLs and key types

| Protocol                                | Base URL                              |
| --------------------------------------- | ------------------------------------- |
| OpenAI (Chat Completions and Responses) | `https://api.veryfront.com/ai/v1`     |
| Anthropic Messages                      | `https://api.veryfront.com/ai/v1`     |
| Gemini                                  | `https://api.veryfront.com/ai/v1beta` |

Anthropic clients append `/v1/messages` to their base URL, so Claude Code and
the official Anthropic SDK take `https://api.veryfront.com/ai`. Clients that
take a full version path, such as the Vercel AI SDK, use
`https://api.veryfront.com/ai/v1`.

Send the key as a Bearer token in the `Authorization` header. Clients can also
send it in their native key header: `x-api-key` for Anthropic clients and
`x-goog-api-key` for Gemini clients.

| Key type     | Project selector                                 |
| ------------ | ------------------------------------------------ |
| Project key  | The key identifies the project.                  |
| Personal key | Send `x-veryfront-project-slug: <PROJECT_SLUG>`. |

Use a project you can access. Replace `<PROJECT_SLUG>` with its slug in the
personal key examples. A sign-in token also needs a project selector.

Account resource API keys cannot call the gateway. The gateway returns
HTTP 403 with `account_key_gateway_not_supported` even if you send a project
selector.

## Choose a model

Name models as `<provider>/<model>`. List the models your key can use:

```bash
curl https://api.veryfront.com/ai/v1/models \
  -H "Authorization: Bearer $VERYFRONT_API_KEY"
```

With a personal key, send the project header on each request. Your tool's
configuration does not apply to `curl`.

```bash
curl https://api.veryfront.com/ai/v1/models \
  -H "Authorization: Bearer $VERYFRONT_API_KEY" \
  -H "x-veryfront-project-slug: <PROJECT_SLUG>"
```

The response uses the OpenAI list shape. Copy the `id` of a model, for example
`anthropic/claude-sonnet-4-6`, into your tool. Each base URL lists only the
models it serves, so an id from this list works on `/ai/v1`.

For Google GenAI, list the Gemini models on `/ai/v1beta` instead:

```bash
curl https://api.veryfront.com/ai/v1beta/models \
  -H "Authorization: Bearer $VERYFRONT_API_KEY"
```

With a personal key, include the project header.

```bash
curl https://api.veryfront.com/ai/v1beta/models \
  -H "Authorization: Bearer $VERYFRONT_API_KEY" \
  -H "x-veryfront-project-slug: <PROJECT_SLUG>"
```

This response uses the Gemini list shape. Each `name` is `models/<model>`, for
example `models/gemini-2.5-flash`. Use the part after `models/` as the model in
the Google GenAI snippet.

The examples below use example ids. Replace them with ids from your list.

## Coding harnesses

### Claude Code

```bash
export ANTHROPIC_BASE_URL="https://api.veryfront.com/ai"
export ANTHROPIC_AUTH_TOKEN="$VERYFRONT_API_KEY"
claude --model anthropic/claude-sonnet-4-6
```

With a personal key, set the project header before you start Claude Code.

```bash
export ANTHROPIC_CUSTOM_HEADERS="x-veryfront-project-slug: <PROJECT_SLUG>"
```

To show the gateway's models in the `/model` picker, set
`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1`. See
[Connect Claude Code to an LLM gateway](https://code.claude.com/docs/en/llm-gateway-connect).

### Codex CLI

Add a provider to Codex's user configuration file, `config.toml` in the Codex configuration directory (see the Codex documentation for its location on your system):

```toml
model = "openai/gpt-5.4-mini"
model_provider = "veryfront"
web_search = "disabled"

[model_providers.veryfront]
name = "Veryfront AI Gateway"
base_url = "https://api.veryfront.com/ai/v1"
env_key = "VERYFRONT_API_KEY"
wire_api = "responses"
```

With a personal key, add the header to `config.toml`.

```toml
[model_providers.veryfront.http_headers]
"x-veryfront-project-slug" = "<PROJECT_SLUG>"
```

Codex uses the Responses API, so choose a model that supports it. See the
[Codex configuration reference](https://developers.openai.com/codex/config-reference).

### Aider

Aider reaches OpenAI-compatible APIs through `OPENAI_API_BASE`. Prefix the
model id with `openai/`:

```bash
export OPENAI_API_BASE="https://api.veryfront.com/ai/v1"
export OPENAI_API_KEY="$VERYFRONT_API_KEY"
aider --model openai/mistral/mistral-small-2503
```

With a personal key, add the header in `.aider.model.settings.yml`.

```yaml
- name: aider/extra_params
  extra_params:
    extra_headers:
      x-veryfront-project-slug: <PROJECT_SLUG>
```

See [Aider OpenAI-compatible APIs](https://aider.chat/docs/llms/openai-compat.html).

### Continue

Add a model with `provider: openai` and `apiBase` to Continue's `config.yaml` (in the Continue configuration directory),
and store the key as a Continue secret named `VERYFRONT_API_KEY`:

```yaml
name: Veryfront
version: 0.0.1
schema: v1

models:
  - name: Veryfront Mistral Small
    provider: openai
    model: mistral/mistral-small-2503
    apiBase: https://api.veryfront.com/ai/v1
    apiKey: ${{ secrets.VERYFRONT_API_KEY }}
```

With a personal key, add `requestOptions` to the same model entry.

```yaml
models:
  - name: Veryfront Mistral Small
    provider: openai
    model: mistral/mistral-small-2503
    apiBase: https://api.veryfront.com/ai/v1
    apiKey: ${{ secrets.VERYFRONT_API_KEY }}
    requestOptions:
      headers:
        x-veryfront-project-slug: <PROJECT_SLUG>
```

See [Continue OpenAI provider](https://docs.continue.dev/customize/model-providers/top-level/openai).

### OpenCode

Add a custom OpenAI-compatible provider to `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "veryfront": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Veryfront AI Gateway",
      "options": {
        "baseURL": "https://api.veryfront.com/ai/v1",
        "apiKey": "{env:VERYFRONT_API_KEY}"
      },
      "models": {
        "mistral/mistral-small-2503": {
          "name": "Mistral Small"
        }
      }
    }
  }
}
```

With a personal key, add `"headers": { "x-veryfront-project-slug": "<PROJECT_SLUG>" }`
to `options`. See [OpenCode providers](https://opencode.ai/docs/providers/).

### Cursor

Cursor's documentation describes its own API keys for OpenAI, Anthropic,
Google, Azure OpenAI, and AWS Bedrock, and routes requests through Cursor's
servers. It does not document a custom OpenAI-compatible base URL, so this
guide does not cover Cursor. See [Cursor API keys](https://cursor.com/docs/settings/api-keys).

## SDKs

Use the snippets as written with a project key. With a personal key, uncomment
the `x-veryfront-project-slug` line and replace `<PROJECT_SLUG>`. Use
`defaultHeaders` in the OpenAI and Anthropic TypeScript SDKs, `default_headers`
in Python, `headers` in the Vercel AI SDK, and `httpOptions.headers` in Google
GenAI.

### OpenAI SDK (TypeScript)

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "https://api.veryfront.com/ai/v1",
  apiKey: process.env.VERYFRONT_API_KEY,
  // Uncomment for a personal key.
  // defaultHeaders: { "x-veryfront-project-slug": "<PROJECT_SLUG>" },
});

const completion = await client.chat.completions.create({
  model: "mistral/mistral-small-2503",
  messages: [{ role: "user", content: "Say hello." }],
});
console.log(completion.choices[0]?.message.content);
```

### OpenAI SDK (Python)

```python
import os

from openai import OpenAI

client = OpenAI(
    base_url="https://api.veryfront.com/ai/v1",
    api_key=os.environ["VERYFRONT_API_KEY"],
    # Uncomment for a personal key.
    # default_headers={"x-veryfront-project-slug": "<PROJECT_SLUG>"},
)

completion = client.chat.completions.create(
    model="mistral/mistral-small-2503",
    messages=[{"role": "user", "content": "Say hello."}],
)
print(completion.choices[0].message.content)
```

### Anthropic SDK (TypeScript)

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://api.veryfront.com/ai",
  apiKey: null,
  authToken: process.env.VERYFRONT_API_KEY,
  // Uncomment for a personal key.
  // defaultHeaders: { "x-veryfront-project-slug": "<PROJECT_SLUG>" },
});

const message = await client.messages.create({
  model: "anthropic/claude-sonnet-4-6",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Say hello." }],
});
console.log(message.content);
```

### Vercel AI SDK

Use `createOpenAI` for OpenAI-protocol models. `.chat()` selects Chat
Completions; the default model function uses the Responses API:

```ts
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";

const veryfront = createOpenAI({
  baseURL: "https://api.veryfront.com/ai/v1",
  apiKey: process.env.VERYFRONT_API_KEY,
  // Uncomment for a personal key.
  // headers: { "x-veryfront-project-slug": "<PROJECT_SLUG>" },
});

const { text } = await generateText({
  model: veryfront.chat("mistral/mistral-small-2503"),
  prompt: "Say hello.",
});
console.log(text);
```

Use `createAnthropic` for Anthropic models. Its base URL includes `/v1`:

```ts
import { createAnthropic } from "@ai-sdk/anthropic";
import { generateText } from "ai";

const veryfront = createAnthropic({
  baseURL: "https://api.veryfront.com/ai/v1",
  authToken: process.env.VERYFRONT_API_KEY,
  // Uncomment for a personal key.
  // headers: { "x-veryfront-project-slug": "<PROJECT_SLUG>" },
});

const { text } = await generateText({
  model: veryfront("anthropic/claude-sonnet-4-6"),
  prompt: "Say hello.",
});
console.log(text);
```

### LangChain (Python)

```python
import os

from langchain_openai import ChatOpenAI

llm = ChatOpenAI(
    model="mistral/mistral-small-2503",
    base_url="https://api.veryfront.com/ai/v1",
    api_key=os.environ["VERYFRONT_API_KEY"],
    # Uncomment for a personal key.
    # default_headers={"x-veryfront-project-slug": "<PROJECT_SLUG>"},
)

print(llm.invoke("Say hello.").content)
```

### Google GenAI (TypeScript)

The Gemini client adds the API version to its base URL, so `/ai` plus the
default `v1beta` reaches `/ai/v1beta`. The client sends `apiKey` in the
`x-goog-api-key` header, which the gateway accepts. Gemini models can be named
with or without the `google/` prefix:

```ts
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({
  apiKey: process.env.VERYFRONT_API_KEY,
  httpOptions: {
    baseUrl: "https://api.veryfront.com/ai",
    // Uncomment for a personal key.
    // headers: { "x-veryfront-project-slug": "<PROJECT_SLUG>" },
  },
});

const response = await ai.models.generateContent({
  model: "gemini-2.5-flash",
  contents: "Say hello.",
});
console.log(response.text);
```

## Known client quirks

- **Codex web search.** Codex sends its hosted `web_search` tool by default,
  and the gateway does not serve that tool yet, so the request is refused. Keep
  `web_search = "disabled"` in `config.toml`, or pass
  `-c web_search=disabled` for one run.
- **Claude Code refusals.** Claude Code prefixes every HTTP 403 with
  `Failed to authenticate`, including a refusal for a model or feature the
  project does not allow. Read the reason after `API Error: 403`. If the key
  works with the `curl` model list above, the refusal is about the request, not
  the key.
- **Codex retries.** Codex retries a refused request five more times by
  default before it shows the error, so a 403 can look like a hang. Set
  `stream_max_retries = 0` in the provider block while you debug.

## Verify it worked

Send one request with the key. A `200` response with a model reply means the
key, base URL, and model id are correct.

Use this command with a project key.

```bash
curl https://api.veryfront.com/ai/v1/chat/completions \
  -H "Authorization: Bearer $VERYFRONT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"mistral/mistral-small-2503","messages":[{"role":"user","content":"Say hello."}]}'
```

With a personal key, include the project header.

```bash
curl https://api.veryfront.com/ai/v1/chat/completions \
  -H "Authorization: Bearer $VERYFRONT_API_KEY" \
  -H "x-veryfront-project-slug: <PROJECT_SLUG>" \
  -H "Content-Type: application/json" \
  -d '{"model":"mistral/mistral-small-2503","messages":[{"role":"user","content":"Say hello."}]}'
```

- For `401`, check that the key is present and valid.
- For `400` asking for a project, check that `x-veryfront-project-slug` names
  a project you can access.
- For `403` with `account_key_gateway_not_supported`, replace the account
  resource key with a project key or a personal key with a project selector.

Every gateway response, including errors and streams, carries an
`x-request-id` header. Include its value when you report a problem, so the
request can be found. Print it with `curl -i` or `curl -D -`.

## Related

- [Providers](./providers.md) for inference inside a Veryfront project.
- [Configuration](./configuration.md#veryfront-cloud-model-routes) for the
  routes the Veryfront SDK uses.
