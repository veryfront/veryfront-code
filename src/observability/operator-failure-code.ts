/**
 * Operator-only record of the platform error code behind a run failure that callers see as generic.
 *
 * @module observability/operator-failure-code
 */

import { testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { serverLogger } from "#veryfront/utils/logger/logger.ts";
import { addActiveSpanEvent } from "./tracing/otlp-setup.ts";

// Platform error codes are upper snake case with at least two words. Requiring the underscore keeps
// out single-token secrets that happen to be upper case, such as a cloud access key id.
const OPERATOR_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const OPERATOR_ERROR_CODE_MAX_LENGTH = 64;

/**
 * Whether an error code may go to operator logs and traces.
 *
 * It checks the shape of the value, not whether it is secret. Lower case, hyphens, dots, colons
 * and slashes are refused, which keeps out host:port values, connection strings and the common
 * API key and token formats, but an upper snake case secret would still pass. It only gates the
 * server-side record. Callers never see the code.
 */
export function isOperatorErrorCode(value: unknown): value is string {
  return typeof value === "string" && value.length <= OPERATOR_ERROR_CODE_MAX_LENGTH &&
    testPrivateRegExp(OPERATOR_ERROR_CODE_PATTERN, value);
}

/** Where a generic failure was reported: the log line and the span event that name its code. */
export interface OperatorFailureSite {
  logMessage: string;
  spanEvent: string;
}

/**
 * Log the code and record it on the active span. A value that fails the strict check is dropped,
 * never logged. Nothing here changes what a caller receives.
 */
export function recordOperatorFailureCode(code: unknown, site: OperatorFailureSite): void {
  if (!isOperatorErrorCode(code)) return;
  serverLogger.warn(site.logMessage, { errorCode: code });
  addActiveSpanEvent(site.spanEvent, { "error.code": code });
}
