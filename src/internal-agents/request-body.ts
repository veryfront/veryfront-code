import {
  getNativeRequestBody,
  isRequestBodyTooLargeError,
  type ReadBodyLimitOptions,
  readBodyWithLimit,
} from "#veryfront/security/input-validation/limits.ts";
import {
  DEFAULT_MAX_BODY_SIZE_BYTES,
  HTTP_PAYLOAD_TOO_LARGE,
} from "#veryfront/utils/constants/index.ts";

export const INTERNAL_AGENT_STREAM_MAX_BODY_BYTES = DEFAULT_MAX_BODY_SIZE_BYTES;
export const INTERNAL_AGENT_CONTROL_PLANE_MAX_BODY_BYTES = 128 * 1024;

export class InternalAgentRequestBodyTooLargeError extends Error {
  readonly status = HTTP_PAYLOAD_TOO_LARGE;

  constructor(message = "Payload too large") {
    super(message);
    this.name = "InternalAgentRequestBodyTooLargeError";
  }
}

export async function readInternalAgentRequestBody(
  request: Request,
  maxBodyBytes = INTERNAL_AGENT_STREAM_MAX_BODY_BYTES,
  options: ReadBodyLimitOptions = {},
): Promise<string> {
  if (!getNativeRequestBody(request)) {
    return "";
  }

  try {
    return await readBodyWithLimit(request, maxBodyBytes, options);
  } catch (error) {
    if (isRequestBodyTooLargeError(error)) {
      throw new InternalAgentRequestBodyTooLargeError();
    }

    throw error;
  }
}
