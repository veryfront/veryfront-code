/**
 * Declarations of what an agent may do for the person it acts for (preview, not yet active).
 *
 * An agent declares `actsForPeople` and each of its tools declares `actsForPerson`, a subset of the
 * agent's list. The names are the delegated capability ids of the Veryfront API
 * (`delegated-user-contract.ts` there); the four lists below classify every one of them. A
 * declaration grants nothing by itself: the API reads it from the agent's source, and an account
 * admin and then the person still have to allow it. Until that ships, the runtime only validates
 * and keeps it.
 *
 * The set is closed on purpose. A name this runtime does not know is refused wherever it is read
 * (`agent()`, `tool()`, `agent.md`), so an agent never runs with a declaration the runtime cannot
 * check. A capability the API adds is added here in the same change that lets agents declare it.
 *
 * Scopes of the account's delegated audiences (the customer's own APIs) are open instead: an agent
 * declares them by audience URI in `actsForPeople.audiences`, and a tool names one in its
 * `actsForPerson` as `<audience URI>#<scope>`. Only their shape is checked here; whether the
 * account has the audience and it lists the scope is decided when the agent is published.
 *
 * @module
 */
import { CONFIG_INVALID } from "#veryfront/errors";
import { slicePrivateArray } from "#veryfront/security/private-array.ts";

const isArray = Array.isArray;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

/**
 * Capabilities that only read. The API's `read` tier, without the account admin reads.
 */
export const ACTS_FOR_PEOPLE_READ_CAPABILITIES = [
  "projects.search",
  "projects.open",
  "runs.list",
  "conversations.list",
  "inbox.read",
  "billing.read",
  "account.members.read",
  "schedules.list",
  "approvals.read",
  "agents.sharing.read",
] as const;

/**
 * Capabilities that change something and run directly. The API's `write` tier, without
 * `input_requests.answer`.
 */
export const ACTS_FOR_PEOPLE_WRITE_CAPABILITIES = [
  "projects.create",
  "schedules.activate",
  "schedules.pause",
] as const;

/**
 * Capabilities that change something only after the person approves the exact request on a card.
 * The API's `approval` tier, without the account admin actions.
 */
export const ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES = [
  "agents.create",
  "agents.share",
  "agents.audience.update",
  "agents.unshare",
  "account.invitations.create",
  "deployments.promote",
] as const;

/**
 * Delegated capabilities an agent can never declare. The account admin capabilities,
 * `input_requests.answer`: answering the person's own cards would let an agent approve its own requests,
 * and `evals.run`, which only the Veryfront Agent holds.
 */
export const ACTS_FOR_PEOPLE_FORBIDDEN_CAPABILITIES = [
  "input_requests.answer",
  "account.members.role.update",
  "account.members.remove",
  "account.seats.update",
  "account.budgets.read",
  "account.budgets.update",
  "account.api_keys.read",
  "account.api_keys.create",
  "account.api_keys.revoke",
  "evals.run",
] as const;

/** A delegated capability an agent may declare in its `read` group. */
export type ActsForPeopleReadCapability = (typeof ACTS_FOR_PEOPLE_READ_CAPABILITIES)[number];
/** A delegated capability an agent may declare in its `write` group. */
export type ActsForPeopleWriteCapability = (typeof ACTS_FOR_PEOPLE_WRITE_CAPABILITIES)[number];
/** A delegated capability an agent may declare in its `sensitive` group. */
export type ActsForPeopleSensitiveCapability =
  (typeof ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES)[number];

/** A delegated capability an agent or tool may declare. */
export type ActsForPersonCapability =
  | ActsForPeopleReadCapability
  | ActsForPeopleWriteCapability
  | ActsForPeopleSensitiveCapability;

/**
 * One scope of a delegated audience as a tool's `actsForPerson` names it: `<audience URI>#<scope>`,
 * such as `"https://orders.example.com#orders:read"`. Its agent declares the scope under
 * `actsForPeople.audiences`.
 */
export type AudienceScopeReference = `https://${string}#${string}`;

/** One entry of a tool's `actsForPerson`: a delegated capability or an audience scope. */
export type ActsForPersonName = ActsForPersonCapability | AudienceScopeReference;

/**
 * The scopes of one delegated audience an agent may use for the person, grouped by tier. Each
 * scope is one OAuth scope token the account's audience lists, in one group only.
 */
export interface ActsForPeopleAudienceDeclaration {
  /** Scopes that only read. */
  read?: readonly string[];
  /** Scopes that change something and run directly. */
  write?: readonly string[];
  /** Scopes that need the person's approval. Veryfront refuses requests under them for now. */
  sensitive?: readonly string[];
}

/** Longest audience URI, as the account's audience registry holds it. */
const AUDIENCE_URI_MAX_LENGTH = 2048;
/** Most audiences one `actsForPeople.audiences` may name. */
const AUDIENCES_MAX = 100;
/** Most names one group or one tool's `actsForPerson` may hold. @internal */
export const ACTS_FOR_PERSON_NAMES_MAX = 64;
const AUDIENCE_SCOPE_MAX_LENGTH = 128;
/** Longest tool declaration entry, including the '#' between URI and scope. @internal */
export const ACTS_FOR_PERSON_NAME_MAX_LENGTH = AUDIENCE_URI_MAX_LENGTH + 1 +
  AUDIENCE_SCOPE_MAX_LENGTH;
/** One OAuth scope token (RFC 6749 section 3.3): printable ASCII without space, quote or backslash. */
const AUDIENCE_SCOPE_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * The canonical form of an audience URI, as the Veryfront API compares it, or undefined when it is
 * not one: an absolute `https` URL with a host, no credentials and no fragment. Scheme and host are
 * lower-cased and a bare `/` path is dropped.
 * @internal
 */
export function normalizeAudienceUri(value: string): string | undefined {
  if (value.length > AUDIENCE_URI_MAX_LENGTH || /\s/.test(value) || value.includes("#")) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash) {
    return undefined;
  }
  const path = url.pathname === "/" ? "" : url.pathname;
  const canonical = `https://${url.host}${path}${url.search}`;
  return canonical.length > AUDIENCE_URI_MAX_LENGTH ? undefined : canonical;
}

/** Whether `value` is one OAuth scope token an audience can list. @internal */
export function isAudienceScopeToken(value: string): boolean {
  return value.length <= AUDIENCE_SCOPE_MAX_LENGTH && AUDIENCE_SCOPE_PATTERN.test(value);
}

/**
 * The canonical `<audience URI>#<scope>` of an audience scope, or undefined when `audience` is not
 * an https audience URI or `scope` is not one scope token.
 * @internal
 */
export function formatAudienceScopeReference(
  audience: string,
  scope: string,
): AudienceScopeReference | undefined {
  const canonical = normalizeAudienceUri(audience);
  if (!canonical || !isAudienceScopeToken(scope)) return undefined;
  return `${canonical}#${scope}` as AudienceScopeReference;
}

/** The canonical form of `<audience URI>#<scope>`, or undefined when `value` is not one. */
function parseAudienceScopeReference(value: string): AudienceScopeReference | undefined {
  const hash = value.indexOf("#");
  if (hash <= 0) return undefined;
  return formatAudienceScopeReference(value.slice(0, hash), value.slice(hash + 1));
}

/**
 * What an agent may do for the person it acts for, grouped by tier (preview, not yet active).
 * Each capability sits in the group of its tier, and in one group only.
 */
export interface ActsForPeopleDeclaration {
  /** Capabilities that only read. */
  read?: readonly ActsForPeopleReadCapability[];
  /** Capabilities that change something and run directly. */
  write?: readonly ActsForPeopleWriteCapability[];
  /** Capabilities that run only after the person approves the request on a card. */
  sensitive?: readonly ActsForPeopleSensitiveCapability[];
  /**
   * Scopes of the account's delegated audiences, keyed by audience URI and grouped by tier. A tool
   * names one as `<audience URI>#<scope>` in its `actsForPerson` and calls the audience with
   * `context.asPerson.delegatedRequest()`.
   * `{ "https://orders.example.com": { read: ["orders:read"] } }`.
   */
  audiences?: Readonly<Record<string, Readonly<ActsForPeopleAudienceDeclaration>>>;
}

type ActsForPeopleGroup = "read" | "write" | "sensitive";

const GROUPS: Readonly<Record<ActsForPeopleGroup, readonly string[]>> = objectFreeze({
  read: ACTS_FOR_PEOPLE_READ_CAPABILITIES,
  write: ACTS_FOR_PEOPLE_WRITE_CAPABILITIES,
  sensitive: ACTS_FOR_PEOPLE_SENSITIVE_CAPABILITIES,
});
const GROUP_NAMES: readonly ActsForPeopleGroup[] = objectFreeze(["read", "write", "sensitive"]);

const GROUP_OF = new Map<string, ActsForPeopleGroup>();
for (const group of GROUP_NAMES) {
  for (const capability of GROUPS[group]) GROUP_OF.set(capability, group);
}
const FORBIDDEN = new Set<string>(ACTS_FOR_PEOPLE_FORBIDDEN_CAPABILITIES);
/** Why a forbidden capability cannot be declared, where it is not an account admin capability. */
const FORBIDDEN_REASONS = new Map<string, string>([
  ["input_requests.answer", "an agent cannot answer the person's own approval cards"],
  ["evals.run", "only the Veryfront Agent can run evals for people"],
]);

function invalid(owner: string, detail: string): never {
  throw CONFIG_INVALID.create({ detail: `${owner} ${detail}` });
}

/** Check one capability name, naming why it cannot be declared. */
function readCapability(owner: string, field: string, value: unknown): ActsForPersonCapability {
  if (typeof value !== "string" || value.length === 0) {
    invalid(owner, `"${field}" entries must be delegated capability ids.`);
  }
  if (value.includes("#")) {
    invalid(
      owner,
      `"${field}" cannot name the audience scope "${value}"; declare it under "actsForPeople.audiences".`,
    );
  }
  if (FORBIDDEN.has(value)) {
    const reason = FORBIDDEN_REASONS.get(value) ??
      "agents cannot act for people with account admin capabilities";
    invalid(owner, `"${field}" cannot declare "${value}": ${reason}.`);
  }
  if (!GROUP_OF.has(value)) {
    invalid(owner, `"${field}" names an unknown delegated capability "${value}".`);
  }
  return value as ActsForPersonCapability;
}

/** Copy a list of capabilities once each, in order, refusing anything that is not one. */
function readCapabilityList(
  owner: string,
  field: string,
  value: unknown,
): ActsForPersonCapability[] {
  if (!isArray(value)) invalid(owner, `"${field}" must be an array of delegated capability ids.`);
  const seen = new Set<string>();
  const capabilities: ActsForPersonCapability[] = [];
  for (const entry of slicePrivateArray(value as readonly unknown[])) {
    const capability = readCapability(owner, field, entry);
    if (seen.has(capability)) continue;
    seen.add(capability);
    capabilities.push(capability);
  }
  return capabilities;
}

/**
 * Validate and freeze a tool's `actsForPerson` declaration. `undefined` stays unset. An audience
 * scope is kept in canonical form, so the host compares it as the Veryfront API does.
 * @internal
 */
export function snapshotActsForPerson(
  value: unknown,
  toolId: string,
): readonly ActsForPersonName[] | undefined {
  if (value === undefined) return undefined;
  const owner = `Tool "${toolId}"`;
  const field = "actsForPerson";
  if (!isArray(value)) invalid(owner, `"${field}" must be an array of delegated capability ids.`);
  const entries = slicePrivateArray(value as readonly unknown[]);
  if (entries.length > ACTS_FOR_PERSON_NAMES_MAX) {
    invalid(owner, `"${field}" may name at most ${ACTS_FOR_PERSON_NAMES_MAX} entries.`);
  }
  const seen = new Set<string>();
  const names: ActsForPersonName[] = [];
  for (const entry of entries) {
    let name: ActsForPersonName;
    if (typeof entry === "string" && entry.includes("#")) {
      const reference = parseAudienceScopeReference(entry);
      if (!reference) {
        invalid(
          owner,
          `"${field}" names "${entry}", which is not <https audience URI>#<scope>.`,
        );
      }
      name = reference;
    } else {
      name = readCapability(owner, field, entry);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return objectFreeze(names);
}

/** Check one list of scopes of one audience. */
function readAudienceScopeList(owner: string, field: string, value: unknown): string[] {
  if (!isArray(value)) invalid(owner, `"${field}" must be an array of scopes.`);
  const entries = slicePrivateArray(value as readonly unknown[]);
  if (entries.length > ACTS_FOR_PERSON_NAMES_MAX) {
    invalid(owner, `"${field}" may name at most ${ACTS_FOR_PERSON_NAMES_MAX} scopes.`);
  }
  const seen = new Set<string>();
  const scopes: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !isAudienceScopeToken(entry)) {
      invalid(owner, `"${field}" entries must be OAuth scope tokens.`);
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    scopes.push(entry);
  }
  return scopes;
}

/** Validate and freeze the groups one `actsForPeople.audiences` entry declares. */
function snapshotAudienceGroups(
  owner: string,
  uri: string,
  groups: unknown,
): Readonly<ActsForPeopleAudienceDeclaration> {
  if (groups === null || typeof groups !== "object" || isArray(groups)) {
    invalid(
      owner,
      `"actsForPeople.audiences" entry "${uri}" must have "read", "write" or "sensitive" lists.`,
    );
  }
  const groupRecord = groups as Record<string, unknown>;
  for (const key of objectKeys(groupRecord)) {
    if (!objectHasOwn(GROUPS, key)) {
      invalid(
        owner,
        `"actsForPeople.audiences" entry "${uri}" has an unknown group "${key}"; use "read", "write" or "sensitive".`,
      );
    }
  }
  const declaration: ActsForPeopleAudienceDeclaration = {};
  const groupOf = new Map<string, ActsForPeopleGroup>();
  for (const group of GROUP_NAMES) {
    if (!objectHasOwn(groupRecord, group) || groupRecord[group] === undefined) continue;
    const field = `actsForPeople.audiences["${uri}"].${group}`;
    const scopes = readAudienceScopeList(owner, field, groupRecord[group]);
    for (const scope of scopes) {
      const other = groupOf.get(scope);
      if (other !== undefined) {
        invalid(
          owner,
          `"actsForPeople.audiences" entry "${uri}" names "${scope}" in both "${other}" and "${group}".`,
        );
      }
      groupOf.set(scope, group);
    }
    declaration[group] = objectFreeze(scopes);
  }
  return objectFreeze(declaration);
}

/** Validate and freeze `actsForPeople.audiences`, keyed by canonical audience URI. */
function snapshotAudiences(
  owner: string,
  value: unknown,
): Readonly<Record<string, Readonly<ActsForPeopleAudienceDeclaration>>> {
  if (value === null || typeof value !== "object" || isArray(value)) {
    invalid(owner, `"actsForPeople.audiences" must be an object keyed by audience URI.`);
  }
  const record = value as Record<string, unknown>;
  const uris = objectKeys(record);
  if (uris.length > AUDIENCES_MAX) {
    invalid(owner, `"actsForPeople.audiences" may name at most ${AUDIENCES_MAX} audiences.`);
  }
  const audiences: Record<string, Readonly<ActsForPeopleAudienceDeclaration>> = {};
  const spelled = new Map<string, string>();
  for (const uri of uris) {
    const audience = normalizeAudienceUri(uri);
    if (!audience) {
      invalid(
        owner,
        `"actsForPeople.audiences" names "${uri}", which is not an https audience URI.`,
      );
    }
    const previous = spelled.get(audience);
    if (previous !== undefined) {
      invalid(
        owner,
        `"actsForPeople.audiences" names "${uri}" and "${previous}", the same audience.`,
      );
    }
    spelled.set(audience, uri);
    audiences[audience] = snapshotAudienceGroups(owner, uri, record[uri]);
  }
  return objectFreeze(audiences);
}

/**
 * Validate and freeze an agent's `actsForPeople` declaration. `undefined` stays unset.
 * @internal
 */
export function snapshotActsForPeople(
  value: unknown,
  agentId: string | undefined,
): Readonly<ActsForPeopleDeclaration> | undefined {
  if (value === undefined) return undefined;
  const owner = agentId ? `Agent "${agentId}"` : "Agent";
  if (value === null || typeof value !== "object" || isArray(value)) {
    invalid(owner, `"actsForPeople" must be an object with "read", "write" or "sensitive" lists.`);
  }
  const record = value as Record<string, unknown>;
  for (const key of objectKeys(record)) {
    if (!objectHasOwn(GROUPS, key) && key !== "audiences") {
      invalid(
        owner,
        `"actsForPeople" has an unknown group "${key}"; use "read", "write", "sensitive" or "audiences".`,
      );
    }
  }
  const declaration: ActsForPeopleDeclaration = {};
  for (const group of GROUP_NAMES) {
    if (!objectHasOwn(record, group) || record[group] === undefined) continue;
    const field = `actsForPeople.${group}`;
    const capabilities = readCapabilityList(owner, field, record[group]);
    for (const capability of capabilities) {
      const tier = GROUP_OF.get(capability);
      if (tier !== group) {
        invalid(
          owner,
          `"${field}" cannot declare "${capability}"; it belongs in "actsForPeople.${tier}".`,
        );
      }
    }
    (declaration as Record<string, unknown>)[group] = objectFreeze(capabilities);
  }
  if (objectHasOwn(record, "audiences") && record.audiences !== undefined) {
    declaration.audiences = snapshotAudiences(owner, record.audiences);
  }
  return objectFreeze(declaration);
}

/**
 * A plain, mutable copy of a validated declaration, for a serialized agent definition.
 * @internal
 */
export function copyActsForPeopleDeclaration(
  declaration: Readonly<ActsForPeopleDeclaration>,
): {
  read?: string[];
  write?: string[];
  sensitive?: string[];
  audiences?: Record<string, { read?: string[]; write?: string[]; sensitive?: string[] }>;
} {
  const copy: {
    read?: string[];
    write?: string[];
    sensitive?: string[];
    audiences?: Record<string, { read?: string[]; write?: string[]; sensitive?: string[] }>;
  } = {};
  for (const group of GROUP_NAMES) {
    const capabilities = declaration[group];
    if (capabilities) copy[group] = slicePrivateArray<string>(capabilities);
  }
  if (declaration.audiences) {
    const audiences: Record<string, { read?: string[]; write?: string[]; sensitive?: string[] }> =
      {};
    for (const uri of objectKeys(declaration.audiences)) {
      const groups = declaration.audiences[uri]!;
      const groupCopy: { read?: string[]; write?: string[]; sensitive?: string[] } = {};
      for (const group of GROUP_NAMES) {
        const scopes = groups[group];
        if (scopes) groupCopy[group] = slicePrivateArray<string>(scopes);
      }
      audiences[uri] = groupCopy;
    }
    copy.audiences = audiences;
  }
  return copy;
}

/**
 * Every capability an agent's `actsForPeople` declaration names, and each audience scope it
 * declares as `<audience URI>#<scope>`. @internal
 */
export function listActsForPeopleCapabilities(
  declaration: Readonly<ActsForPeopleDeclaration> | undefined,
): Set<string> {
  const capabilities = new Set<string>();
  if (!declaration) return capabilities;
  for (const group of GROUP_NAMES) {
    for (const capability of declaration[group] ?? []) capabilities.add(capability);
  }
  for (const uri of objectKeys(declaration.audiences ?? {})) {
    const groups = declaration.audiences![uri]!;
    for (const group of GROUP_NAMES) {
      for (const scope of groups[group] ?? []) {
        const reference = formatAudienceScopeReference(uri, scope);
        if (reference) capabilities.add(reference);
      }
    }
  }
  return capabilities;
}

/**
 * Refuse a tool whose `actsForPerson` names a capability its agent's `actsForPeople` does not.
 * @internal
 */
export function assertActsForPersonWithinAgent(
  agentId: string,
  toolName: string,
  declared: unknown,
  agentCapabilities: ReadonlySet<string>,
): void {
  // An entry that did not come through `tool()` may hold anything; check it as `tool()` would.
  const toolCapabilities = snapshotActsForPerson(declared, toolName);
  if (!toolCapabilities) return;
  for (const capability of toolCapabilities) {
    if (agentCapabilities.has(capability)) continue;
    invalid(
      `Agent "${agentId}"`,
      `tool "${toolName}" declares actsForPerson "${capability}", which the agent's "actsForPeople" does not declare.`,
    );
  }
}
