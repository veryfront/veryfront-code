import { parseIntegrationToolIdentity } from "#veryfront/integrations/source-policy.ts";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import { replacePrivateRegExp, testPrivateRegExp } from "#veryfront/security/private-regexp.ts";
import { privateTextToLowerCase } from "#veryfront/security/private-text.ts";

/** Qualified resource groups reuse the catalog's domain and resource, never tool-id guesses. */
export function isPlatformResourceGroup(query: string): boolean {
  return query.length <= 256 &&
    testPrivateRegExp(
      /^veryfront__[a-z0-9]+(?:[_-][a-z0-9]+)*__[a-z0-9]+(?:[_-][a-z0-9]+)*__$/,
      query,
    );
}

/** The same group key drives startup guidance and deferred search. */
export function toolGroupPrefix(
  tool: { readonly name: string; readonly discovery?: unknown },
): string | undefined {
  const identity = parseIntegrationToolIdentity(tool.name);
  const discovery = readToolDiscoveryMetadata(tool);
  if ((!identity || identity.integration === "veryfront") && discovery?.type === "platform") {
    const { domain, resource } = discovery;
    if (domain && resource) {
      // Catalog resource labels are display text, such as "Users" and "API keys".
      const resourceKey = replacePrivateRegExp(/ +/g, privateTextToLowerCase(resource), "-");
      const prefix = `veryfront__${domain}__${resourceKey}__`;
      if (isPlatformResourceGroup(prefix)) return prefix;
    }
  }
  return identity ? `${identity.integration}__` : undefined;
}
