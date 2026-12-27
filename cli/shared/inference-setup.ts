/**
 * How a reader gets inference for local agents. The copy itself lives in
 * `src/agent/inference-setup.ts`, because the chat a failed run is read in shows
 * the same answer and `cli/` imports `src/`, never the other way round. This
 * module stays as the CLI's import path for it.
 */

export {
  DEFAULT_AGENT_MODEL_NAME,
  defaultModelKeyMismatchLine,
  DEV_ENV_RESTART_LINE,
  inferenceSetupOptionLines,
  NO_INFERENCE_HEADING,
  PROVIDER_KEY_ENV_NAMES,
} from "../../src/agent/inference-setup.ts";

export { missingCloudProjectHint } from "../../src/agent/inference-diagnostics.ts";
