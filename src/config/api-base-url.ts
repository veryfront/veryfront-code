import {
  privateTextCharCodeAt,
  privateTextEndsWith,
  privateTextSlice,
  privateTextTrim,
} from "#veryfront/security/private-text.ts";

/** Derive the REST base from the legacy API URL for runtime and CLI replay. */
export function deriveApiBaseUrl(apiUrl: string | undefined): string | undefined {
  if (apiUrl === undefined) return undefined;
  apiUrl = privateTextTrim(apiUrl);
  let end = apiUrl.length;
  while (end > 0 && privateTextCharCodeAt(apiUrl, end - 1) === 47) end--;
  if (end === 0) return undefined;
  const normalized = privateTextSlice(apiUrl, 0, end);
  return privateTextEndsWith(normalized, "/graphql")
    ? `${privateTextSlice(normalized, 0, -"/graphql".length)}/api`
    : normalized;
}
