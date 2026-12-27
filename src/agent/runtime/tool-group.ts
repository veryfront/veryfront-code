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

/** Shorten only generated platform keys. Keep local or mixed range endpoints literal. */
export function compactPlatformQuery(query: string): string {
  const match = execPrivateRegExp(
    /^veryfront__([a-z0-9_-]+)__([a-z0-9_-]+)__(?:#veryfront__([a-zA-Z0-9_-]+)\.\.veryfront__([a-zA-Z0-9_-]+))?$/,
    query,
  );
  if (!match) return query;
  const key = `@${match[1]}/${match[2]}`;
  return match[3] ? `${key}#${match[3]}..${match[4]}` : key;
}

/** Expand before matching so compact queries reuse the full catalog and range checks. */
export function expandPlatformQuery(query: string): string {
  const match = execPrivateRegExp(
    /^@([a-z0-9_-]+)\/([a-z0-9_-]+)(?:#([a-z0-9_-]+)\.\.([a-z0-9_-]+))?$/i,
    query,
  );
  if (!match) return query;
  const key = `veryfront__${match[1]}__${match[2]}__`;
  return match[3] ? `${key}#veryfront__${match[3]}..veryfront__${match[4]}` : key;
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

const GROUP_SIZE = 9;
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

type GroupEntry = { prefix: string; count: number };

function appendRanges(groups: GroupEntry[], base: string, members: string[]) {
  apply(sort, members, []);
  for (let start = 0; start < members.length; start += GROUP_SIZE) {
    const count = Math.min(GROUP_SIZE, members.length - start);
    const prefix = `${base}${members[start]}..${members[start + count - 1]}`;
    if (prefix.length <= 256) groups[groups.length] = { prefix, count };
  }
}

/** Use full names so a local id and its platform counterpart stay distinct. */
export function platformToolRanges(prefix: string, names: string[]) {
  const groups: GroupEntry[] = [];
  if (names.length <= GROUP_SIZE) return groups;
  for (let i = 0; i < names.length; i++) {
    if (!testPrivateRegExp(/^[a-zA-Z0-9_-]+$/, names[i]!)) return groups;
  }
  appendRanges(groups, `${prefix}#`, names);
  return groups;
}

export function parsePlatformRange(query: string) {
  const match = execPrivateRegExp(/^([^#]+)#([a-zA-Z0-9_-]+)\.\.([a-zA-Z0-9_-]+)$/, query);
  if (!match) return;
  const prefix = privateTextToLowerCase(match[1]!);
  if (!isPlatformResourceGroup(prefix)) return;
  const first = match[2]!;
  const last = match[3]!;
  return (tool: { readonly name: string; readonly discovery?: unknown }) =>
    tool.name >= first && tool.name <= last && toolGroupPrefix(tool) === prefix;
}

/** Split a large deferred namespace into copyable, bounded queries. */
export function appToolGroups(namespace: string, ids: readonly string[]) {
  const groups: GroupEntry[] = [];
  if (ids.length <= GROUP_SIZE || namespace === "veryfront") return groups;
  const resources = createPrivateMap<string, string[]>();
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index]!;
    const resource = appResource(id);
    const members = resources.get(resource) ?? [];
    members[members.length] = id;
    resources.set(resource, members);
  }
  for (const [resource, members] of resources) {
    const base = `${namespace}__#${resource}`;
    if (members.length > GROUP_SIZE) {
      appendRanges(groups, `${base}:`, members);
    } else if (base.length <= 256) {
      groups[groups.length] = { prefix: base, count: members.length };
    }
  }
  return groups;
}

/** Group keys are ASCII. Compare the tails after the first edit, including adjacent swaps. */
function oneEditApart(left: string, right: string): boolean {
  if (left.length > right.length) return oneEditApart(right, left);
  if (right.length - left.length > 1 || left === right) return false;
  let i = 0;
  while (i < left.length && left[i] === right[i]) i++;
  if (left.length !== right.length) {
    return privateTextSlice(left, i) === privateTextSlice(right, i + 1);
  }
  if (privateTextSlice(left, i + 1) === privateTextSlice(right, i + 1)) return true;
  return left[i] === right[i + 1] && left[i + 1] === right[i] &&
    privateTextSlice(left, i + 2) === privateTextSlice(right, i + 2);
}

type GroupCandidate = { readonly name: string; readonly discovery?: unknown };

function retryGroupKey(tool: GroupCandidate, kind: "namespace" | "resource" | "subgroup") {
  if (kind === "resource") return toolGroupPrefix(tool);
  const identity = parseIntegrationToolIdentity(tool.name);
  if (!identity) return;
  if (kind === "namespace") return `${identity.integration}__`;
  if (identity.integration === "veryfront") return;
  return `${identity.integration}__#${appResource(identity.toolId)}`;
}

/** Only suggest a unique spelling from the same bounded catalog that was searched. */
export function suggestToolGroup(
  query: string,
  kind: "namespace" | "resource" | "subgroup",
  candidates: readonly GroupCandidate[],
): string | undefined {
  // A range selects exact, case-sensitive endpoints. Never correct its boundaries.
  if (kind === "subgroup" && !testPrivateRegExp(/__#[a-z0-9]+$/, query)) return;
  let suggestion: string | undefined;
  for (let i = 0; i < candidates.length; i++) {
    const key = retryGroupKey(candidates[i]!, kind);
    if (!key || key === suggestion || key.length > 256 || !oneEditApart(query, key)) continue;
    if (suggestion) return;
    suggestion = key;
  }
  return suggestion;
}
