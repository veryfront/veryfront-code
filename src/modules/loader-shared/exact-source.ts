/** A generated client reference has already resolved its project source. */
const SOURCE_PARAM = "vf_source";
const EXACT = "exact";

export function exactSourceUrl(path: string): string {
  return `/_vf_modules/${path}.js?${SOURCE_PARAM}=${EXACT}`;
}

export function requestsExactSource(params: URLSearchParams): boolean {
  return params.get(SOURCE_PARAM) === EXACT;
}

export function parseModuleAddress(address: string): { path: string; exact: boolean } {
  const target = address.split("#", 1)[0]!;
  const query = target.indexOf("?");
  if (query < 0) return { path: target, exact: false };
  return {
    path: target.slice(0, query),
    exact: requestsExactSource(new URLSearchParams(target.slice(query + 1))),
  };
}
