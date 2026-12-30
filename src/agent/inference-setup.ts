/**
 * How a reader gets inference for local agents, in one place so `init`, `dev`
 * and the chat a run fails in give the same answer.
 *
 * The Cloud AI Gateway needs a linked project. The `dev` prompt links one and
 * starts connected dev, which syncs the source to the project's Cloud preview
 * (`createConnectedDevSourceSync`), so the copy must disclose that sync. Point
 * readers at that prompt, not `veryfront push`: push uploads the source without
 * starting dev, so it is not the direct way to gateway inference in local dev.
 *
 * It lives under `src/` rather than in `cli/shared/` because the chat UI shows
 * the same answer when a run finds no credentials, and `cli/` imports `src/`,
 * never the other way round. `cli/shared/inference-setup.ts` re-exports it, so
 * the CLI's own import path is unchanged.
 *
 * @module agent/inference-setup
 */

/**
 * The code an AG-UI route answers a run with when no provider credential is
 * configured at all (`createAgUiRequestErrorResponse`). It is the setup gap, and
 * only that: a local engine that failed to load answers `NO_AI_AVAILABLE`, which
 * keeps its own message because a provider key would not fix it.
 */
export const NO_MODEL_CREDENTIALS_CODE = "NO_MODEL_CREDENTIALS";

/** Setup guidance when a Cloud credential has no project scope. */
export const MISSING_CLOUD_PROJECT_MESSAGE =
  "Veryfront Cloud credentials are configured, but no project is set. Set VERYFRONT_PROJECT_SLUG to your project slug to use the AI Gateway.";

/** Provider keys the runtime reads from the environment for direct inference. */
export const PROVIDER_KEY_ENV_NAMES = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
] as const;

/**
 * Heading for the setup hint. It names what was checked instead of claiming no
 * model can run: a project can use `local/...` models, or a provider it
 * registers in code, which the CLI cannot see.
 */
export const NO_INFERENCE_HEADING =
  "No provider key or linked Cloud project found. To use hosted models, choose one:";

/**
 * The model the runtime gives an agent that sets none (`DEFAULT_AGENT_MODEL`
 * in the agent runtime). Without the gateway it needs `OPENAI_API_KEY`.
 */
export const DEFAULT_AGENT_MODEL_NAME = "openai/gpt-5.4-mini";

/**
 * The `dev` banner warning for provider keys the default model cannot use: an
 * agent sets no model, and the runtime cannot serve the default, so its first
 * request fails with `default-model-credential-mismatch`. The keys stay listed
 * under Inference: a request can still pick a model of their provider.
 * `"auto"` is offered only when it resolves to direct inference here: with
 * Veryfront Cloud selected, it prefers the gateway.
 */
export function defaultModelKeyMismatchLine(
  keyNames: readonly string[],
  options: { autoRunsDirect: boolean },
): string {
  const names = keyNames.length > 1
    ? `${keyNames.slice(0, -1).join(", ")} or ${keyNames.at(-1)}`
    : keyNames[0];
  const models = options.autoRunsDirect ? '"auto" or "<provider>/<model>"' : '"<provider>/<model>"';
  return `Agents that set no model use "${DEFAULT_AGENT_MODEL_NAME}", which needs OPENAI_API_KEY. To use ${names}, set the agent's model to ${models}.`;
}

/**
 * Shown after the options in `dev` only: `dev` reads `.env` once at startup
 * (`loadDevProjectEnv`), so a key added while it runs needs a restart.
 */
export const DEV_ENV_RESTART_LINE = "After you edit .env, restart veryfront dev.";

/** The two ways to get inference, as indented list lines without a heading. */
export function inferenceSetupOptionLines(): string[] {
  const [defaultKey, ...otherKeys] = PROVIDER_KEY_ENV_NAMES;
  const otherKeyNames = `${otherKeys.slice(0, -1).join(", ")}, or ${otherKeys.at(-1)}`;
  return [
    '- Veryfront Cloud AI Gateway: run veryfront login, then run veryfront dev and select Veryfront Cloud at "How should your agent get a model?". This links a Cloud project, and veryfront dev syncs your source to its Cloud preview.',
    "  Cloud uses Veryfront credits or your account's selected OpenAI or Anthropic key. Add a key in Studio under Account settings > AI provider keys to use it for that provider's models. If the selected key is unavailable, the request fails and does not fall back to credits.",
    `- Your own key, on this machine: set ${defaultKey} in .env, which works with the default model.`,
    // The default agent model is openai/gpt-5.4-mini; another provider's key
    // alone fails with default-model-credential-mismatch.
    `  For ${otherKeyNames}, also set your agent's model to "auto" or "<provider>/<model>".`,
  ];
}

/**
 * The same two options for a surface that is not a terminal: the chat a run
 * fails in draws each line in its own block, so the list markers and the
 * continuation indent the banner relies on are dropped. Derived from
 * {@link inferenceSetupOptionLines} rather than written again, so the chat and
 * the terminal cannot drift apart.
 */
export function inferenceSetupChatLines(): string[] {
  return inferenceSetupOptionLines().map((line) => line.replace(/^(- |\s+)/, ""));
}
