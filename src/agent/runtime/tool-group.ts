import { parseIntegrationToolIdentity } from "#veryfront/integrations/source-policy.ts";
import { readToolDiscoveryMetadata } from "#veryfront/tool/discovery-metadata.ts";
import { createPrivateMap } from "#veryfront/security/private-map.ts";
import {
  execPrivateRegExp,
  replacePrivateRegExp,
  testPrivateRegExp,
} from "#veryfront/security/private-regexp.ts";
import {
  privateTextLastIndexOf,
  privateTextSlice,
  privateTextToLowerCase,
} from "#veryfront/security/private-text.ts";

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

const APP_GROUP_SIZE = 9;
const sort = Array.prototype.sort;
const apply = Reflect.apply;

// Integration discovery metadata names the provider, not the resource.
// Use the last word of the ID as a navigation hint, never as an executable ID.
function appResource(id: string): string {
  const end = Math.max(privateTextLastIndexOf(id, "_"), privateTextLastIndexOf(id, "-"));
  const word = privateTextToLowerCase(privateTextSlice(id, end + 1));
  if (!word || testPrivateRegExp(/^\d+$/, word)) return "other";
  if (testPrivateRegExp(/ies$/, word)) return privateTextSlice(word, 0, -3) + "y";
  return replacePrivateRegExp(/([^su])s$/, word, "$1");
}

/** A # cannot occur in an executable tool name. Ranges stay stable as tools load. */
export function parseAppGroup(query: string) {
  const match = execPrivateRegExp(
    /^([a-z0-9_-]+)__#([a-z0-9]+)(?::([a-z0-9_-]+)\.\.([a-z0-9_-]+))?$/i,
    query,
  );
  if (!match) return;
  const namespace = privateTextToLowerCase(match[1]!);
  if (namespace === "veryfront") return;
  const resource = privateTextToLowerCase(match[2]!);
  const first = match[3];
  const last = match[4];
  return (name: string) => {
    const identity = parseIntegrationToolIdentity(name);
    if (!identity || identity.integration !== namespace) return false;
    const id = identity.toolId;
    return appResource(id) === resource &&
      (first === undefined || last === undefined || (id >= first && id <= last));
  };
}

/** Split a large deferred namespace into copyable, bounded queries. */
export function appToolGroups(namespace: string, ids: readonly string[]) {
  const groups: { prefix: string; count: number }[] = [];
  if (ids.length <= APP_GROUP_SIZE || namespace === "veryfront") return groups;
  const resources = createPrivateMap<string, string[]>();
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index]!;
    const resource = appResource(id);
    const members = resources.get(resource) ?? [];
    members[members.length] = id;
    resources.set(resource, members);
  }
  for (const [resource, members] of resources) {
    apply(sort, members, []);
    const base = `${namespace}__#${resource}`;
    for (let start = 0; start < members.length; start += APP_GROUP_SIZE) {
      const count = Math.min(APP_GROUP_SIZE, members.length - start);
      const prefix = members.length <= APP_GROUP_SIZE
        ? base
        : `${base}:${members[start]}..${members[start + count - 1]}`;
      if (prefix.length <= 256) groups[groups.length] = { prefix, count };
    }
  }
  return groups;
}
