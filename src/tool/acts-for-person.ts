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
 * Delegated capabilities an agent can never declare. The account admin capabilities, and
 * `input_requests.answer`: answering the person's own cards would let an agent approve its own requests.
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
}

type ActsForPeopleGroup = keyof ActsForPeopleDeclaration;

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

function invalid(owner: string, detail: string): never {
  throw CONFIG_INVALID.create({ detail: `${owner} ${detail}` });
}

/** Check one capability name, naming why it cannot be declared. */
function readCapability(owner: string, field: string, value: unknown): ActsForPersonCapability {
  if (typeof value !== "string" || value.length === 0) {
    invalid(owner, `"${field}" entries must be delegated capability ids.`);
  }
  if (FORBIDDEN.has(value)) {
    invalid(
      owner,
      value === "input_requests.answer"
        ? `"${field}" cannot declare "input_requests.answer": an agent cannot answer the person's own approval cards.`
        : `"${field}" cannot declare "${value}": agents cannot act for people with account admin capabilities.`,
    );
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
 * Validate and freeze a tool's `actsForPerson` declaration. `undefined` stays unset.
 * @internal
 */
export function snapshotActsForPerson(
  value: unknown,
  toolId: string,
): readonly ActsForPersonCapability[] | undefined {
  if (value === undefined) return undefined;
  return objectFreeze(readCapabilityList(`Tool "${toolId}"`, "actsForPerson", value));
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
    if (!objectHasOwn(GROUPS, key)) {
      invalid(
        owner,
        `"actsForPeople" has an unknown group "${key}"; use "read", "write" or "sensitive".`,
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
  return objectFreeze(declaration);
}

/**
 * A plain, mutable copy of a validated declaration, for a serialized agent definition.
 * @internal
 */
export function copyActsForPeopleDeclaration(
  declaration: Readonly<ActsForPeopleDeclaration>,
): { read?: string[]; write?: string[]; sensitive?: string[] } {
  const copy: { read?: string[]; write?: string[]; sensitive?: string[] } = {};
  for (const group of GROUP_NAMES) {
    const capabilities = declaration[group];
    if (capabilities) copy[group] = slicePrivateArray<string>(capabilities);
  }
  return copy;
}

/** Every capability an agent's `actsForPeople` declaration names. @internal */
export function listActsForPeopleCapabilities(
  declaration: Readonly<ActsForPeopleDeclaration> | undefined,
): Set<string> {
  const capabilities = new Set<string>();
  if (!declaration) return capabilities;
  for (const group of GROUP_NAMES) {
    for (const capability of declaration[group] ?? []) capabilities.add(capability);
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
