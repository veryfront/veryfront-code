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
  const policy = response.headers.get("cache-control");
  if (policy && /(?:^|,)\s*no-store\s*(?:,|$)/i.test(policy)) return response;
  try {
    response.headers.set("cache-control", "private, no-cache");
    return response;
  } catch {
    // Fetch responses have immutable headers; keep their body stream intact.
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
