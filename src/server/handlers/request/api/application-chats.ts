/**
 * The saved chats of a deployed app, which its host reads and changes for one user of the app.
 *
 * @module server/handlers/request/api/application-chats
 */
import type { ApplicationChats } from "#veryfront/agent/runtime/application-inference-admission.ts";
import {
  type CallApplicationChats,
  createDeployedChatBackend,
} from "#veryfront/chat/backend/deployed.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import { VeryfrontError } from "#veryfront/errors/types.ts";
import { getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import type { HandlerContext } from "#veryfront/types";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import {
  captureHostApplicationAuthority,
  discard,
  type HostApplicationInferenceAdmissionOptions,
  ownFields,
  responseBody,
} from "./application-inference-admission.ts";

const parseJson = JSON.parse;
const stringifyJson = JSON.stringify;
const apply = Reflect.apply;
const timeout = AbortSignal.timeout.bind(AbortSignal);
const anySignal = AbortSignal.any.bind(AbortSignal);
const statusGetter = Object.getOwnPropertyDescriptor(Response.prototype, "status")!.get!;

const CALL_TIMEOUT_MS = 30_000;
/** A page can hold 100 messages with files as data URLs. */
const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

function refusal(status: number): VeryfrontError {
  return API_CLIENT_ERROR.create({
    detail: "The saved chats API did not accept a request",
    status,
  });
}

/**
 * Open the saved chats of the application a request is for. Call it before authored route modules
 * execute. Returns `undefined` when the host cannot save chats for it.
 */
export function createHostApplicationChats(
  context: HandlerContext,
  options?: HostApplicationInferenceAdmissionOptions,
): ApplicationChats | undefined {
  const authority = captureHostApplicationAuthority(context, options);
  const headers = authority?.projectHeaders;
  if (!authority || !headers) return undefined;
  const { transport, baseUrl, source } = authority;

  const callFor = (owner: string): CallApplicationChats => async (path, fields, signal) => {
    const deadline = timeout(CALL_TIMEOUT_MS);
    const callSignal = signal ? anySignal([signal, deadline]) : deadline;
    try {
      const response = await transport(`${baseUrl}${path}`, {
        method: "POST",
        headers,
        body: stringifyJson(ownFields({
          ...fields,
          project_id: source.projectId,
          project_slug: source.projectSlug,
          environment_name: source.environmentName,
          app_user_id: owner,
        })),
        redirect: "error",
        signal: callSignal,
      });
      const status = apply(statusGetter, response, []) as number;
      if (status !== 200 && status !== 201) {
        await discard(response);
        throw refusal(status);
      }
      const stream = responseBody(response);
      const body = await readResponseTextPrefix(
        { body: stream ? { getReader: () => getPrivateStreamReader(stream) } : null },
        MAX_ANSWER_BYTES,
        callSignal,
        { fatalUtf8: true },
      );
      if (body.truncated) throw refusal(502);
      return parseJson(body.text);
    } catch (error) {
      if (error instanceof VeryfrontError) throw error;
      signal?.throwIfAborted();
      // The cause can name the internal host.
      throw refusal(502);
    }
  };
  return { createChatBackend: (owner) => createDeployedChatBackend(callFor(owner)) };
}
