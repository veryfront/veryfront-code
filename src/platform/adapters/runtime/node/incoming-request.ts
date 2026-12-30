import {
  assertArrayWritesUnobserved,
  createNativeRequest,
  createNativeRequestInit,
} from "../../../compat/http/native-request-init.ts";
import { assertNativeHeaderProcessing } from "#veryfront/security/http/native-header-processing.ts";
import { assertNativeRequestDefaults } from "#veryfront/security/http/native-request-processing.ts";

type IncomingRequest =
  | import("node:http").IncomingMessage
  | import("node:http2").Http2ServerRequest;

export const createUpgradeId = crypto.randomUUID.bind(crypto);
export const NativeAbortController = AbortController;

const NativeURL = URL;
const URLToString = NativeURL.prototype.toString;
const URLPathname = Object.getOwnPropertyDescriptor(NativeURL.prototype, "pathname")!.get!;
const URLSearch = Object.getOwnPropertyDescriptor(NativeURL.prototype, "search")!.get!;
const NativeReadableStream = ReadableStream;
const cancelledBodies = new WeakSet<IncomingRequest>();
const WeakSetHas = WeakSet.prototype.has;
const WeakSetAdd = WeakSet.prototype.add;
const Apply = Reflect.apply;
const ObjectKeys = Object.keys;
const ArrayIsArray = Array.isArray;
const StringStartsWith = String.prototype.startsWith;
const RegExpTest = RegExp.prototype.test;
const ABSOLUTE_HTTP_TARGET = /^https?:\/\//i;

/** Private correlation header injected by Node upgrade transports. */
export const NODE_WEBSOCKET_UPGRADE_ID_HEADER = "x-veryfront-node-upgrade-id";

/** Parse separately so a malformed authority still produces a transport 400. */
export function incomingRequestUrl(req: IncomingRequest, fallbackHostname: string): string {
  const http2 = req.httpVersionMajor === 2;
  const authority = http2 ? req.headers[":authority"] : req.headers.host;
  const scheme = http2 && req.headers[":scheme"] === "https" ? "https" : "http";
  let target = req.url ?? "/";
  if (Apply(RegExpTest, ABSOLUTE_HTTP_TARGET, [target])) {
    const absolute = new NativeURL(target);
    target = `${Apply(URLPathname, absolute, [])}${Apply(URLSearch, absolute, [])}`;
  }
  // An explicit root dot segment keeps the complete path, including empty segments.
  const path = Apply(StringStartsWith, target, ["/"]) ? `/.${target}` : `/./${target}`;
  const url = new NativeURL(path, `${scheme}://${authority ?? fallbackHostname}`);
  return Apply(URLToString, url, []);
}

export function isIncomingRequestBodyCancelled(req: IncomingRequest): boolean {
  return Apply(WeakSetHas, cancelledBodies, [req]);
}

function incomingRequestBody(req: IncomingRequest): ReadableStream<Uint8Array> {
  // Keep the response half open when an application stops reading the body.
  // The listener closes the transport after sending that application's reply.
  const iterator = req.iterator({ destroyOnReturn: false });
  return new NativeReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel() {
      Apply(WeakSetAdd, cancelledBodies, [req]);
      req.pause();
      void iterator.return?.().catch(() => undefined);
    },
  }, { highWaterMark: 0 });
}

function appendField(
  headers: [string, string][],
  name: string,
  value: string | string[] | undefined,
  upgrade: boolean,
): void {
  if (typeof value === "string") {
    headers[headers.length] = [name, value];
  } else if (ArrayIsArray(value)) {
    if (upgrade) {
      headers[headers.length] = [name, value[0] ?? ""];
      return;
    }
    for (let i = 0; i < value.length; i++) headers[headers.length] = [name, value[i]!];
  }
}

function incomingHeaders(req: IncomingRequest, upgradeId?: string): [string, string][] {
  const source = req.headers;
  const authority = req.httpVersionMajor === 2 ? source[":authority"] : undefined;
  const names = ObjectKeys(source);
  const headers: [string, string][] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    if (Apply(StringStartsWith, name, [":"])) continue;
    if (typeof authority === "string" && name === "host") continue;
    if (upgradeId !== undefined && name === NODE_WEBSOCKET_UPGRADE_ID_HEADER) continue;
    appendField(headers, name, source[name], upgradeId !== undefined);
  }
  if (typeof authority === "string") headers[headers.length] = ["host", authority];
  if (upgradeId !== undefined) {
    headers[headers.length] = [NODE_WEBSOCKET_UPGRADE_ID_HEADER, upgradeId];
  }
  return headers;
}

/** Convert parsed Node fields without dispatching through replaceable iterators. */
export function createIncomingRequest(
  req: IncomingRequest,
  url: string,
  method: string,
  signal?: AbortSignal,
  upgradeId?: string,
): Request {
  assertNativeHeaderProcessing();
  assertNativeRequestDefaults();
  assertArrayWritesUnobserved();
  const headers = incomingHeaders(req, upgradeId);

  // The native helpers consume pairs by index, preserve separate cookies and
  // pass null-prototype header and option records to the captured constructor.
  const body = upgradeId !== undefined || method === "GET" || method === "HEAD"
    ? null
    : incomingRequestBody(req);
  const init = createNativeRequestInit(undefined, {
    method,
    headers,
    body: body as BodyInit | null,
    signal,
    duplex: body ? "half" : undefined,
  });
  return createNativeRequest(url, init);
}
