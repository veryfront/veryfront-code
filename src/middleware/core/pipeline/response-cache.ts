/** These headers can override Cache-Control at a shared cache. */
export function removeSharedCacheOverrides(headers: Headers): void {
  // Deleting from a live iterator can skip adjacent headers.
  const overrides = [...headers.keys()].filter((name) =>
    /^(?:(?:.+-)?cdn-cache-control|surrogate-control|edge-control|x-accel-expires)$/.test(name)
  );
  for (const name of overrides) headers.delete(name);
}

function applyCachePolicy(headers: Headers): void {
  removeSharedCacheOverrides(headers);
  const policy = headers.get("cache-control");
  if (policy && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(policy)) return;
  const cacheControl = policy && /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(policy)
    ? "private, no-cache, no-transform"
    : "private, no-cache";
  headers.set("cache-control", cacheControl);
}

/** Set defaults on the server before middleware resumes and can supply its own policy. */
export async function openMiddlewareResponse(
  matched: boolean,
  next: () => Promise<Response | undefined>,
  onMatch?: () => void,
): Promise<Response | undefined> {
  if (!matched) return await next();
  onMatch?.();
  const response = await next();
  if (!response || response.status === 101) return response;
  try {
    applyCachePolicy(response.headers);
    return response;
  } catch {
    // Fetch responses have immutable headers; keep their body stream intact.
  }
  const headers = new Headers(response.headers);
  applyCachePolicy(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
