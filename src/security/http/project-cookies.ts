/** Platform cookie names reserved at the hosted proxy boundary. */
const HOST_SESSION = "__Host-authToken";
export const LEGACY_SESSION = "authToken";
const SESSION_FLOW = "__Host-projectFlow";
const apply = Reflect.apply;
const exec = RegExp.prototype.exec;

export function isPlatformCookie(name: string) {
  return name === HOST_SESSION || name === LEGACY_SESSION || name === SESSION_FLOW ||
    name.startsWith(SESSION_FLOW + "-");
}

export function projectHost(host: string) {
  return apply(
    exec,
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(preview|production|staging)\.(veryfront\.org|veryfront\.com)\.?(?::\d+)?$/i,
    [host],
  ) as RegExpExecArray | null;
}

/** Applications cannot issue or replace platform cookies in the upstream response. */
export function filterProjectCookies(response: Response): Response {
  const cookies = response.headers.getSetCookie();
  const kept = cookies.filter((pair) => !isPlatformCookie(pair.split("=", 1)[0]!.trim()));
  if (kept.length === cookies.length) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const pair of kept) headers.append("set-cookie", pair);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
