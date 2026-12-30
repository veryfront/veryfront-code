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
const Apply = Reflect.apply;
const ObjectKeys = Object.keys;
const ArrayIsArray = Array.isArray;
const StringStartsWith = String.prototype.startsWith;

/** Private correlation header injected by Node upgrade transports. */
export const NODE_WEBSOCKET_UPGRADE_ID_HEADER = "x-veryfront-node-upgrade-id";

/** Parse separately so a malformed authority still produces a transport 400. */
export function incomingRequestUrl(req: IncomingRequest, fallbackHostname: string): string {
  const http2 = req.httpVersionMajor === 2;
  const authority = http2 ? req.headers[":authority"] : req.headers.host;
  const scheme = http2 && req.headers[":scheme"] === "https" ? "https" : "http";
  const target = req.url ?? "/";
  // An explicit root dot segment keeps the complete path, including empty segments.
  const path = Apply(StringStartsWith, target, ["/"]) ? `/.${target}` : `/./${target}`;
  const url = new NativeURL(path, `${scheme}://${authority ?? fallbackHostname}`);
  return Apply(URLToString, url, []);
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
  const body = upgradeId !== undefined || method === "GET" || method === "HEAD" ? null : req;
  const init = createNativeRequestInit(undefined, {
    method,
    headers,
    body: body as BodyInit | null,
    signal,
    duplex: body ? "half" : undefined,
  });
  return createNativeRequest(url, init);
}
