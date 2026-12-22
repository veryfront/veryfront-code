import type { operations } from "./contract/api.generated.ts";
import type {
  TransportRequestInit,
  VeryfrontApiTransport,
} from "#veryfront/platform/adapters/veryfront-api-transport.ts";

/** Host-owned transports keep credentials, origin and response decoding outside generated code. */
export interface ApiConfig {
  transport: VeryfrontApiTransport<unknown>;
  /** Required for streams, binary and other non-JSON responses; caller owns body consumption. */
  responseTransport?: VeryfrontApiTransport<Response>;
}
/** Options passed through to the host transport. */
export type ApiOptions = Pick<TransportRequestInit, "signal" | "maxResponseBytes" | "timeoutMs">;
type Section<T, K extends PropertyKey> = K extends keyof T ? Exclude<T[K], undefined> : never;
type Slot<N extends string, T> = [T] extends [never] ? unknown
  : Partial<T> extends T ? { [P in N]?: T }
  : { [P in N]: T };
type Content<T> = T extends { content: infer C } ? C : never;
type Body<C> = {
  [M in keyof C]: M extends "application/json" | `${string}+json` ? { contentType?: M; body: C[M] }
    : { contentType: M; body: BodyInit };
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
/** Shared request construction for generated methods. Authentication and decoding belong to the transport. */
export async function callOperation<K extends keyof operations, Raw extends boolean>(
  config: ApiConfig,
  descriptor: Descriptor,
  input?: ApiInput<K>,
  options?: ApiOptions,
): Promise<ApiResult<K, Raw>> {
  const values = (input ?? {}) as Input;
  const query = new URLSearchParams();
  const headers = new Headers();
  let path = descriptor.route;
  for (const parameter of descriptor.parameters) {
    const source = parameter.in === "path"
      ? values.path
      : parameter.in === "query"
      ? values.query
      : parameter.in === "header"
      ? values.headers
      : undefined;
    const value = source?.[parameter.name];
    if (value === undefined || value === null) {
      if (parameter.required || parameter.in === "path") {
        throw new TypeError(`Missing API ${parameter.in} parameter: ${parameter.name}`);
      }
      continue;
    }
    if (parameter.in === "path") {
      const text = scalar(value);
      if (text === "." || text === ".." || text.length === 0) {
        throw new TypeError(`Invalid API path parameter: ${parameter.name}`);
      }
      path = path.replaceAll(`{${parameter.name}}`, encodeURIComponent(text));
    } else if (parameter.in === "query") {
      if (Array.isArray(value)) {
        if (parameter.explode === false) query.append(parameter.name, value.map(scalar).join(","));
        else for (const item of value) query.append(parameter.name, scalar(item));
      } else query.append(parameter.name, scalar(value));
    } else if (parameter.in === "header") {
      headers.set(
        parameter.name,
        Array.isArray(value) ? value.map(scalar).join(",") : scalar(value),
      );
    }
  }
  let body: BodyInit | undefined;
  if (values.body !== undefined) {
    const media = values.contentType ??
      descriptor.media.find((type) => type === "application/json" || type.endsWith("+json"));
    if (!media || !descriptor.media.includes(media)) {
      throw new TypeError("Unsupported API request content type");
    }
    headers.set("Content-Type", media);
    body = media === "application/json" || media.endsWith("+json")
      ? JSON.stringify(values.body)
      : values.body as BodyInit;
  } else if (descriptor.bodyRequired) throw new TypeError("Missing API request body");
  const transport = descriptor.raw ? config.responseTransport : config.transport;
  if (!transport) throw new TypeError("This API operation requires a responseTransport");
  const suffix = query.toString();
  return await transport.request(path + (suffix ? `?${suffix}` : ""), {
    ...options,
    method: descriptor.method,
    headers,
    body,
  }) as ApiResult<K, Raw>;
}
