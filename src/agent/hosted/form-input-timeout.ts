import { CANONICAL_FORM_INPUT_TOOL_ID, FORM_INPUT_TOOL_ID } from "../platform-tool-names.ts";

/** Time a hosted form remains answerable. */
export const HOSTED_FORM_INPUT_TIMEOUT_MS = 30 * 60_000;
/** Polling grace lets a submission at expiry reach the local tool. */
export const HOSTED_FORM_INPUT_POLL_TIMEOUT_MS = HOSTED_FORM_INPUT_TIMEOUT_MS + 5_000;
/** Leave time to create the request and handle its final snapshot. */
export const HOSTED_FORM_INPUT_RUNNING_TIMEOUT_MS = HOSTED_FORM_INPUT_TIMEOUT_MS + 60_000;

/** Both hosted form aliases use the same bounded watchdog deadline. */
export const HOSTED_FORM_INPUT_TIMEOUT_MS_BY_TOOL_NAME: Readonly<Record<string, number>> = {
  [FORM_INPUT_TOOL_ID]: HOSTED_FORM_INPUT_RUNNING_TIMEOUT_MS,
  [CANONICAL_FORM_INPUT_TOOL_ID]: HOSTED_FORM_INPUT_RUNNING_TIMEOUT_MS,
};
