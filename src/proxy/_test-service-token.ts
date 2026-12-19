function base64url(value: string): string {
  return btoa(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Build an unsigned token shaped like the service tokens the token endpoint
 * issues: a JWT whose payload names the project it was issued for. `label`
 * keeps tokens for one project distinguishable in assertions.
 */
export function createTestServiceToken(
  claims: Record<string, unknown>,
  label = "a",
): string {
  return `${base64url('{"alg":"none"}')}.${base64url(JSON.stringify(claims))}.sig-${label}`;
}
