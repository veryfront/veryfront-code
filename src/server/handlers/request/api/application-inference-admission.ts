import { defineSchema, lazySchema } from "#veryfront/schemas";
import type { HandlerContext } from "#veryfront/types";
import {
  getHostApiOriginExcludingEnvFile,
  getHostEnv,
} from "#veryfront/platform/compat/process.ts";
import { resolveVeryfrontInferenceApiBaseUrlFromHostEnv } from "#veryfront/platform/cloud/resolver.ts";
import { createHostInternalOriginBoundOutboundFetch } from "#veryfront/security/http/outbound-fetch.ts";
import { API_CLIENT_ERROR } from "#veryfront/errors/error-registry.ts";
import type { ApplicationChatTurn } from "#veryfront/agent/runtime/application-inference-admission.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import { cancelPrivateStream, getPrivateStreamReader } from "#veryfront/security/private-stream.ts";
import {
  decryptApplicationInferenceToken,
  type EncryptedInferenceToken,
  generateApplicationInferenceEncryptionKeyPair,
  MAX_ENCRYPTED_INFERENCE_TOKEN_FIELD_BYTES,
} from "./application-inference-crypto.ts";

const parseJson = JSON.parse;
const stringifyJson = JSON.stringify;
const randomUUID = crypto.randomUUID.bind(crypto);
const NativeURL = URL;
const createObject = Object.create;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const keys = Object.keys;
const objectFreeze = Object.freeze;
const timeout = AbortSignal.timeout.bind(AbortSignal);
const encodeBasic = globalThis.btoa.bind(globalThis);
const apply = Reflect.apply;
const bodyGetter = getOwnPropertyDescriptor(Response.prototype, "body")!.get!;
const okGetter = getOwnPropertyDescriptor(Response.prototype, "ok")!.get!;
const statusGetter = getOwnPropertyDescriptor(Response.prototype, "status")!.get!;

const CHAT_ADMISSION_TIMEOUT_MS = 30_000;

const hostApplicationInferenceEncryptionKeyPair = generateApplicationInferenceEncryptionKeyPair();

export function responseBody(response: Response): ReadableStream<Uint8Array> | null {
  return apply(bodyGetter, response, []);
}

/** Cancel the unread body of a response. */
export async function discard(response: Response): Promise<void> {
  const body = responseBody(response);
  if (body) await cancelPrivateStream(body);
}

/** Copy fields to an object that inherits no `toJSON` from project code. */
export function ownFields(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const payload: Record<string, unknown> = createObject(null);
  for (const key of keys(fields)) {
    defineProperty(payload, key, { value: fields[key], enumerable: true });
  }
  return payload;
}

function encodePayload(fields: Readonly<Record<string, unknown>>): string {
  return stringifyJson(ownFields(fields));
}

const admissionSchema = lazySchema(defineSchema((v) => {
  const sealed = () =>
    v.object({
      ephemeralPublicKey: v.string().min(1).max(MAX_ENCRYPTED_INFERENCE_TOKEN_FIELD_BYTES),
      iv: v.string().min(1).max(MAX_ENCRYPTED_INFERENCE_TOKEN_FIELD_BYTES),
      tag: v.string().min(1).max(MAX_ENCRYPTED_INFERENCE_TOKEN_FIELD_BYTES),
      ciphertext: v.string().min(1).max(MAX_ENCRYPTED_INFERENCE_TOKEN_FIELD_BYTES),
    }).strict();
  return v.object({
    runId: v.string().uuid(),
    expiresAt: v.string().datetime(),
    encryptedInferenceToken: sealed(),
    encryptedRunEventToken: sealed().optional(),
  }).strict();
}));

export type ApplicationInferenceStatus = "completed" | "failed" | "cancelled";
export type ApplicationInferenceAdmission = {
  readonly runId: string;
  readonly inferenceToken: string;
  /** Appends the run's events; absent when the API does not issue one. */
  readonly runEventToken?: string;
  readonly expiresAt: string;
  finalize(status: ApplicationInferenceStatus): Promise<void>;
};
export type ApplicationInferenceAdmitter = (
  agentId: string,
  chat?: ApplicationChatTurn,
) => Promise<ApplicationInferenceAdmission>;

export interface HostApplicationInferenceAdmissionOptions {
  readonly getHostEnv?: (key: string) => string | undefined;
  readonly createOriginBoundFetch?: (origin: string) => typeof fetch;
}

const EMPTY_HOST_APPLICATION_INFERENCE_ADMISSION_OPTIONS = objectFreeze(
  createObject(null),
) as HostApplicationInferenceAdmissionOptions;

function readOwnFunctionOption<Key extends keyof HostApplicationInferenceAdmissionOptions>(
  options: HostApplicationInferenceAdmissionOptions,
  key: Key,
): HostApplicationInferenceAdmissionOptions[Key] | undefined {
  const descriptor = getOwnPropertyDescriptor(options, key);
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) {
    throw new TypeError(`Application inference admission option ${key} must be a data property`);
  }
  if (descriptor.value === undefined) return undefined;
  if (typeof descriptor.value !== "function") {
    throw new TypeError(`Application inference admission option ${key} must be a function`);
  }
  return descriptor.value as HostApplicationInferenceAdmissionOptions[Key];
}

/** What the host may do for the application of one request. */
export interface HostApplicationAuthority {
  readonly transport: typeof fetch;
  /** Start of every internal application URL. */
  readonly baseUrl: string;
  readonly source: {
    readonly projectId: string;
    readonly projectSlug: string;
    readonly environmentName: string;
    readonly releaseId: string;
  };
  readonly headers: Readonly<Record<string, string>>;
  /** With the token that the API checks against the project. Absent when the request has none. */
  readonly projectHeaders?: Readonly<Record<string, string>>;
}

/**
 * Capture host authority before authored route modules execute. Returns `undefined` when the
 * request is not for a production release, and `null` when the host has no credential.
 */
export function captureHostApplicationAuthority(
  context: HandlerContext,
  options: HostApplicationInferenceAdmissionOptions =
    EMPTY_HOST_APPLICATION_INFERENCE_ADMISSION_OPTIONS,
): HostApplicationAuthority | null | undefined {
  if (
    context.isLocalProject === true || !context.projectId || !context.projectSlug ||
    !context.releaseId || !context.environmentName ||
    (context.resolvedEnvironment ?? context.requestContext?.mode) !== "production"
  ) return undefined;

  const readHostEnv = readOwnFunctionOption(options, "getHostEnv") ?? getHostEnv;
  const username = readHostEnv("VERYFRONT_API_INTERNAL_USER");
  const password = readHostEnv("VERYFRONT_API_INTERNAL_PASS");
  if (!username || !password) return null;
  const credentials = `${username}:${password}`;
  const authorization = `Basic ${encodeBasic(credentials)}`;
  const origin = getHostApiOriginExcludingEnvFile("VERYFRONT_API_INTERNAL_URL") ??
    resolveVeryfrontInferenceApiBaseUrlFromHostEnv();
  const transport = (
    readOwnFunctionOption(options, "createOriginBoundFetch") ??
      createHostInternalOriginBoundOutboundFetch
  )(origin);
  const projectToken = context.proxyToken ?? context.requestContext?.token;
  return objectFreeze({
    transport,
    baseUrl: `${origin}/internal/application-agui-inference`,
    source: objectFreeze({
      projectId: context.projectId,
      projectSlug: context.projectSlug,
      environmentName: context.environmentName,
      releaseId: context.releaseId,
    }),
    headers: objectFreeze({ authorization, "content-type": "application/json" }),
    projectHeaders: projectToken
      ? objectFreeze({ authorization, "content-type": "application/json", "x-token": projectToken })
      : undefined,
  });
}

/** Admit the runs of one request. Call it before authored route modules execute. */
export function createHostApplicationInferenceAdmission(
  request: Request,
  context: HandlerContext,
  options?: HostApplicationInferenceAdmissionOptions,
): ApplicationInferenceAdmitter | undefined {
  const authority = captureHostApplicationAuthority(context, options);
  if (authority === undefined) return undefined;
  if (authority === null) {
    return () => Promise.reject(new Error("Application inference admission is unavailable"));
  }
  const { transport, baseUrl, headers } = authority;
  const source = { ...authority.source, routePath: new NativeURL(request.url).pathname };
  let outlivesRequest = false;
  return async (agentId, chat) => {
    // A saved reply continues when the browser leaves, and so do the agents that it calls.
    outlivesRequest ||= chat !== undefined;
    const signal = outlivesRequest ? timeout(CHAT_ADMISSION_TIMEOUT_MS) : request.signal;
    const keyPair = hostApplicationInferenceEncryptionKeyPair;
    const admit = (runEventToken: boolean) =>
      transport(`${baseUrl}/admissions`, {
        method: "POST",
        headers: authority.projectHeaders ?? headers,
        body: encodePayload({
          ...source,
          requestId: randomUUID(),
          agentId,
          inferencePublicKey: keyPair.publicKey,
          // Asks for a token to append the run's events (its tool calls and citations).
          ...(runEventToken ? { runEventToken: true } : {}),
          ...(chat ? { chat: ownFields({ ...chat }) } : {}),
        }),
        redirect: "error",
        signal,
      });
    let response = await admit(true);
    // A saved reply is built from the run's events, so a chat never runs without them.
    if (!chat && apply(statusGetter, response, []) === 400) {
      // An API that predates run event tokens refuses the field before admitting
      // anything, so asking again without it admits the run exactly once.
      await discard(response);
      response = await admit(false);
    }
    if (!apply(okGetter, response, [])) {
      await discard(response);
      const status = apply(statusGetter, response, []);
      if (chat && (status === 404 || status === 409)) {
        throw API_CLIENT_ERROR.create({ detail: "The chat cannot be answered now", status });
      }
      throw new Error("Application inference admission failed");
    }
    const stream = responseBody(response);
    const body = await readResponseTextPrefix(
      { body: stream ? { getReader: () => getPrivateStreamReader(stream) } : null },
      40_000,
      signal,
      { fatalUtf8: true },
    );
    if (body.truncated) {
      throw new Error("Application inference admission response exceeded its limit");
    }
    const admitted = admissionSchema.parse(parseJson(body.text));
    const inferenceToken = decryptApplicationInferenceToken({
      privateKey: keyPair.privateKey,
      runId: admitted.runId,
      expiresAt: admitted.expiresAt,
      encryptedInferenceToken: admitted.encryptedInferenceToken as EncryptedInferenceToken,
    });
    const encryptedRunEventToken = admitted.encryptedRunEventToken;
    const runEventToken = encryptedRunEventToken
      ? decryptApplicationInferenceToken({
        privateKey: keyPair.privateKey,
        runId: admitted.runId,
        expiresAt: admitted.expiresAt,
        encryptedInferenceToken: encryptedRunEventToken as EncryptedInferenceToken,
        use: "run_event",
      })
      : undefined;
    if (chat && !runEventToken) throw new Error("Application inference admission failed");
    const admission: ApplicationInferenceAdmission = {
      runId: admitted.runId,
      inferenceToken,
      ...(runEventToken ? { runEventToken } : {}),
      expiresAt: admitted.expiresAt,
      async finalize(status) {
        const finalized = await transport(
          `${baseUrl}/runs/${admitted.runId}/finalize`,
          {
            method: "POST",
            headers,
            body: encodePayload({ status, inferenceToken }),
            redirect: "error",
            signal: timeout(5_000),
          },
        );
        await discard(finalized);
        if (!apply(okGetter, finalized, [])) {
          throw new Error("Application inference finalization failed");
        }
      },
    };
    // Native async resolution must not consult a tenant-installed inherited then getter.
    defineProperty(admission, "then", { value: undefined });
    return admission;
  };
}
