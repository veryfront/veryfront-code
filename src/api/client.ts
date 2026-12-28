import type { operations } from "./contract/api.generated.ts";
import { readApiConnection } from "./connection.ts";
import {
  createVeryfrontApiTransport,
  readVeryfrontApiResponse,
  type TransportRequestInit,
  type VeryfrontApiTransport,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";

/** Read the slug, title, detail and status the API reported with a failed call. */
export {
  readVeryfrontApiProblem,
  type VeryfrontApiProblem,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";

/** Host-owned transports own credentials and origin and honor per-request onResponse decoding. */
export interface ApiConfig {
  transport: VeryfrontApiTransport<unknown>;
  /** Required for streams, binary and other non-JSON responses; caller owns body consumption. */
  responseTransport?: VeryfrontApiTransport<Response>;
}
/** Options passed through to the host transport. */
export type ApiOptions = Pick<TransportRequestInit, "signal" | "maxResponseBytes" | "timeoutMs"> & {
  /** Select a supported response representation for stream or binary operations. */
  accept?: string;
  /** Inspect success headers, for example ETag or Location, without consuming the body. */
  onHeaders?: (headers: Headers) => void;
};
/** Create canonical JSON and Response transports with no automatic retries. */
export function createApiConfig(options: {
  /** API origin, for example `https://api.veryfront.com`. */
  apiUrl: string;
  /** The credential, or a function that returns the current one for each request. */
  authToken: string | (() => string);
  authMode?: "bearer" | "api-key" | "none";
}): ApiConfig {
  const common = {
    ...readApiConnection(options),
    authMode: options.authMode,
    retry: { maxRetries: 0, initialDelay: 0, maxDelay: 0 },
  };
  return {
    transport: createVeryfrontApiTransport<unknown>(common),
    responseTransport: createVeryfrontApiTransport<Response>({
      ...common,
      onResponse: async (response, init, url, signal) => {
        if (!response.ok) await readVeryfrontApiResponse(response, init, url, signal);
        return response;
      },
    }),
  };
}
type Section<T, K extends PropertyKey> = K extends keyof T ? Exclude<T[K], undefined> : never;
type Slot<N extends string, T> = [T] extends [never] ? unknown
  : Partial<T> extends T ? { [P in N]?: T }
  : { [P in N]: T };
type Content<T> = T extends { content: infer C } ? C : never;
type Body<C> = {
  [M in keyof C]: M extends "application/json" | `${string}+json` ? { contentType?: M; body: C[M] }
    : { contentType: M extends `${string}*${string}` ? string : M; body: BodyInit };
}[keyof C];
type BodySlot<T> = "requestBody" extends keyof T ?
    | Body<Content<Section<T, "requestBody">>>
    | (undefined extends T["requestBody"] ? { body?: never; contentType?: never } : never)
  : unknown;
/** Contract-derived request parameters and body. */
export type ApiInput<K extends keyof operations> =
  & Slot<"path", Section<Section<operations[K], "parameters">, "path">>
  & Slot<"query", Section<Section<operations[K], "parameters">, "query">>
  & Slot<"headers", Section<Section<operations[K], "parameters">, "header">>
  & BodySlot<operations[K]>;
/** Calls without required input accept no arguments. */
export type ApiArgs<K extends keyof operations> = Partial<ApiInput<K>> extends ApiInput<K>
  ? [input?: ApiInput<K>, options?: ApiOptions]
  : [input: ApiInput<K>, options?: ApiOptions];
type Success<T> = T extends { responses: infer R } ? R[
    {
      [S in keyof R]: `${S & (number | string)}` extends `2${string}` ? S : never;
    }[keyof R]
  ]
  : never;
type JsonResult<T> = T extends { content: infer C }
  ? C[Extract<keyof C, "application/json" | `${string}+json`>]
  : undefined;
/** JSON success bodies are typed; non-JSON operations return the caller-owned Response. */
export type ApiResult<K extends keyof operations, Raw extends boolean> = Raw extends true ? Response
  : JsonResult<Success<operations[K]>>;
interface Parameter {
  name: string;
  in: string;
  required?: boolean;
  style?: string;
  explode?: boolean;
}
interface Descriptor {
  route: string;
  method: string;
  parameters: readonly Parameter[];
  bodyRequired: boolean;
  media: readonly string[];
  raw: boolean;
  emptyStatuses?: readonly number[];
  responseMedia?: readonly string[];
  nullQueryDefaults?: Record<string, Record<string, string>>;
}
interface Input {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  contentType?: string;
  body?: unknown;
}
function scalar(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new TypeError("API parameter must be a string, number or boolean");
  }
  return String(value);
}
function parameterValue(values: Input, parameter: Parameter): unknown {
  const sources: Record<string, Record<string, unknown> | undefined> = {
    path: values.path,
    query: values.query,
    header: values.headers,
  };
  return sources[parameter.in]?.[parameter.name];
}
function appendQuery(query: URLSearchParams, parameter: Parameter, value: unknown): void {
  if (!Array.isArray(value)) {
    query.append(parameter.name, scalar(value));
    return;
  }
  if (parameter.explode === false) {
    query.append(parameter.name, value.map(scalar).join(","));
    return;
  }
  for (const item of value) query.append(parameter.name, scalar(item));
}
function serializeParameter(
  path: string,
  query: URLSearchParams,
  headers: Headers,
  parameter: Parameter,
  value: unknown,
): string {
  if (parameter.in === "path") {
    const text = scalar(value);
    if (text === "." || text === ".." || text.length === 0) {
      throw new TypeError(`Invalid API path parameter: ${parameter.name}`);
    }
    return path.replaceAll(`{${parameter.name}}`, encodeURIComponent(text));
  }
  if (parameter.in === "query") appendQuery(query, parameter, value);
  else if (parameter.in === "header") {
    headers.set(parameter.name, Array.isArray(value) ? value.map(scalar).join(",") : scalar(value));
  } else throw new TypeError(`Unsupported API parameter location: ${parameter.in}`);
  return path;
}
function normalizeQuery(descriptor: Descriptor, values: Input): Input {
  const query = { ...values.query };
  for (const [parameter, defaults] of Object.entries(descriptor.nullQueryDefaults ?? {})) {
    if (query[parameter] !== null) continue;
    for (const [name, value] of Object.entries(defaults)) query[name] ??= value;
  }
  return { ...values, query };
}
function responseHeaders(descriptor: Descriptor, headers: Headers, options?: ApiOptions): void {
  const accept = options?.accept ?? descriptor.responseMedia?.[0];
  if (!accept) return;
  const supported = descriptor.responseMedia ?? [];
  if (!supported.includes(accept) && !matchesMedia(accept, supported)) {
    throw new TypeError("Unsupported API response content type");
  }
  headers.set("Accept", accept);
}
function serializeParameters(descriptor: Descriptor, values: Input) {
  const query = new URLSearchParams();
  const headers = new Headers();
  let path = descriptor.route;
  for (const parameter of descriptor.parameters) {
    const value = parameterValue(values, parameter);
    if (value === undefined || value === null) {
      if (parameter.required || parameter.in === "path") {
        throw new TypeError(`Missing API ${parameter.in} parameter: ${parameter.name}`);
      }
      continue;
    }
    path = serializeParameter(path, query, headers, parameter, value);
  }
  return { path, query, headers };
}
function matchesMedia(media: string, ranges: readonly string[]): boolean {
  const concrete = media.split(";", 1)[0]!.trim().toLowerCase();
  if (concrete.includes("*") || !/^[^\s/]+\/[^\s/]+$/.test(concrete)) return false;
  return ranges.some((range) =>
    range === concrete || range === "*/*" || range === `${concrete.split("/")[0]}/*`
  );
}
function encodeBody(descriptor: Descriptor, values: Input, headers: Headers): BodyInit | undefined {
  let body: BodyInit | undefined;
  if (values.body !== undefined) {
    const media = values.contentType ??
      descriptor.media.find((type) => type === "application/json" || type.endsWith("+json"));
    if (!media || !matchesMedia(media, descriptor.media)) {
      throw new TypeError("Unsupported API request content type");
    }
    headers.set("Content-Type", media);
    body =
      descriptor.media.includes(media) && (media === "application/json" || media.endsWith("+json"))
        ? JSON.stringify(values.body)
        : values.body as BodyInit;
  } else if (descriptor.bodyRequired) throw new TypeError("Missing API request body");
  return body;
}
function responseDecoder(
  descriptor: Descriptor,
  options?: ApiOptions,
): TransportRequestInit["onResponse"] {
  if (!options?.onHeaders && !descriptor.emptyStatuses?.length) return undefined;
  return async (response, init, url, signal) => {
    if (!response.ok) return await readVeryfrontApiResponse(response, init, url, signal);
    options?.onHeaders?.(response.headers);
    if (descriptor.raw) return response;
    if (descriptor.emptyStatuses?.includes(response.status)) {
      await response.body?.cancel();
      return undefined;
    }
    return await readVeryfrontApiResponse(response, init, url, signal);
  };
}
/** Construct contract requests; host transports own authentication and decoding. */
export async function callOperation<K extends keyof operations, Raw extends boolean>(
  config: ApiConfig,
  descriptor: Descriptor,
  input?: ApiInput<K>,
  options?: ApiOptions,
): Promise<ApiResult<K, Raw>> {
  const values = normalizeQuery(descriptor, (input ?? {}) as Input);
  const { path, query, headers } = serializeParameters(descriptor, values);
  responseHeaders(descriptor, headers, options);
  const body = encodeBody(descriptor, values, headers);
  const transport = descriptor.raw ? config.responseTransport : config.transport;
  if (!transport) throw new TypeError("This API operation requires a responseTransport");
  const suffix = query.toString();
  return await transport.request(path + (suffix ? `?${suffix}` : ""), {
    signal: options?.signal,
    timeoutMs: options?.timeoutMs,
    maxResponseBytes: options?.maxResponseBytes,
    errorResponseMode: "problem",
    onResponse: responseDecoder(descriptor, options),
    method: descriptor.method,
    headers,
    body,
  }) as ApiResult<K, Raw>;
}
