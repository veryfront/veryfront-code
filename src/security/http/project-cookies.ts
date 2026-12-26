/** Platform cookie names reserved at the hosted proxy boundary. */
export const HOST_SESSION = "__Host-authToken";
export const LEGACY_SESSION = "authToken";
export const SESSION_FLOW = "__Host-projectFlow";
const apply = Reflect.apply;
const exec = RegExp.prototype.exec;
const decode = decodeURIComponent;

// Use captured intrinsics here too. The hosted service can run alongside application code.
export function readPlatformCookie(header: string, name: string): string | null | undefined {
  if (header.length > 65536) return null;
  const pattern = /(?:^|;)\s*([^;=\s]+)\s*(?:=([^;]*))?(?=;|$)/g;
  let value: string | undefined;
  for (;;) {
    const part = apply(exec, pattern, [header]) as RegExpExecArray | null;
    if (!part) return value;
    if (part[1] !== name) continue;
    if (value !== undefined || !part[2]) return null;
    try {
      value = decode(part[2]);
      if (apply(exec, /[^\u0021-\u007e]/u, [value])) return null;
    } catch {
      return null;
    }
  }
}

export function isPlatformCookie(name: string) {
  return name === HOST_SESSION || name === LEGACY_SESSION || name === SESSION_FLOW ||
    name.startsWith(SESSION_FLOW + "-");
}

export function projectHost(host: string) {
  return apply(
    exec,
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(preview|production|staging)\.(veryfront\.org|veryfront\.com)\.?(?::[0-9]+)?$/i,
    [host],
  ) as RegExpExecArray | null;
}
