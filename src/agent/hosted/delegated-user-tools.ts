/**
 * Host tools that read the Veryfront API as the person an interactive hosted
 * run acts for, and the project reference resolver built on the same reads.
 *
 * Every call goes through the run's delegated API client, the only reader of
 * the delegated grant. A tool builds a fixed API path from validated input and
 * returns the JSON body the API answered. It never sees the grant, so the grant
 * cannot reach tool output, model input or logs. The tools exist only for a
 * run that carries a grant.
 *
 * @module agent/hosted/delegated-user-tools
 */

import { defineSchema } from "#veryfront/schemas/index.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { type HostToolSet, tool, type ToolExecutionContext } from "#veryfront/tool";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import { hasProjectIdentityControlCharacters } from "#veryfront/utils/project-identity.ts";

import {
  type ConfirmedAgentProjectContextSwitch,
  INVALID_AGENT_PROJECT_REFERENCE_MESSAGE,
  normalizeAgentProjectIdentity,
  normalizeAgentProjectReference,
} from "../project/context.ts";
import type { HostedDelegatedUserApiClient } from "./delegated-user-credential.ts";

/** The part of the delegated API client the tools use. */
export type HostedDelegatedUserApi = Pick<HostedDelegatedUserApiClient, "request">;

/**
 * The delegated read tools, one per phase 1 capability of the grant. An agent
 * lists these names in its tool policy.
 */
export const HOSTED_DELEGATED_USER_TOOL_NAMES = [
  "user_projects_search",
  "user_project_get",
  "user_runs_list",
  "user_conversations_list",
  "user_inbox_read",
  "user_billing_read",
  "user_account_members_list",
] as const;

/** Name of one delegated read tool. */
export type HostedDelegatedUserToolName = typeof HOSTED_DELEGATED_USER_TOOL_NAMES[number];

/** A JSON body larger than this is refused instead of truncated into invalid JSON. */
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_PAGE_SIZE = 100;
const MAX_REFERENCE_CHARS = 256;
const MAX_SEARCH_CHARS = 200;
const MAX_CURSOR_CHARS = 2048;
/** Pages of 100 read while looking for a project by its name. */
const NAME_SEARCH_MAX_PAGES = 10;

type QueryValue = string | number | boolean | readonly string[] | undefined;

function requirePathSegment(value: unknown, name: string): string {
  if (
    typeof value !== "string" || value.length === 0 || value.length > MAX_REFERENCE_CHARS ||
    value !== value.trim() || value === "." || value === ".." ||
    hasProjectIdentityControlCharacters(value)
  ) {
    throw INVALID_ARGUMENT.create({
      detail: `${name} must be a trimmed non-empty identifier without control characters`,
    });
  }
  return encodeURIComponent(value);
}

function buildPath(path: string, query: Record<string, QueryValue> = {}): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      search.append(name, String(value));
      continue;
    }
    for (const entry of value) search.append(name, entry);
  }
  const serialized = search.toString();
  return serialized ? `${path}?${serialized}` : path;
}

function cancelWithoutWaiting(response: Response): void {
  let cancellation: Promise<void> | undefined;
  try {
    cancellation = response.body?.cancel();
  } catch {
    // The body is locked or already closed.
  }
  void cancellation?.catch(() => undefined);
}

/** A failure the model can act on. It names the status, never a header or a credential. */
function apiFailure(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error(
      `The Veryfront API refused this read (${status}). The person may not have access, or the read is not available to the agent in this chat.`,
    );
  }
  if (status === 404) {
    return new Error("The Veryfront API found nothing for this reference (404).");
  }
  if (status === 429) {
    return new Error("The Veryfront API rate limit was reached (429). Try again later.");
  }
  return new Error(`The Veryfront API request failed (${status}).`);
}

type DelegatedJson = { status: number; body: unknown };

/** GET one API path as the person and parse its JSON body. Non-2xx statuses are returned. */
async function getJson(
  api: HostedDelegatedUserApi,
  path: string,
  abortSignal: AbortSignal | undefined,
): Promise<DelegatedJson> {
  const response = await api.request(path, {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(abortSignal ? { signal: abortSignal } : {}),
  });
  const status = response.status;
  if (status < 200 || status > 299) {
    cancelWithoutWaiting(response);
    return { status, body: undefined };
  }
  const prefix = await readResponseTextPrefix(response, MAX_RESPONSE_BYTES, abortSignal);
  if (prefix.truncated) {
    throw new Error(
      "The Veryfront API response is too large to return. Ask for fewer items with limit.",
    );
  }
  try {
    return { status, body: JSON.parse(prefix.text) as unknown };
  } catch {
    throw new Error("The Veryfront API response was not valid JSON.");
  }
}

async function readJson(
  api: HostedDelegatedUserApi,
  path: string,
  context: ToolExecutionContext | undefined,
): Promise<unknown> {
  const result = await getJson(api, path, context?.abortSignal);
  if (result.status < 200 || result.status > 299) throw apiFailure(result.status);
  return result.body;
}

const pageFields = (v: SchemaValidator) => ({
  limit: v.number().int().min(1).max(MAX_PAGE_SIZE).optional()
    .describe("Items per page, 1 to 100."),
  cursor: v.string().min(1).max(MAX_CURSOR_CHARS).optional()
    .describe("page_info.next from the previous page."),
});

const getProjectsSearchSchema = defineSchema((v) =>
  v.object({
    search: v.string().min(1).max(MAX_SEARCH_CHARS).optional()
      .describe("Text to match against project names and slugs."),
    account_id: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Only projects of this account."),
    access: v.enum(["all", "owned", "invited", "shared"]).optional(),
    ...pageFields(v),
  }).strict()
);

const getProjectGetSchema = defineSchema((v) =>
  v.object({
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS)
      .describe("Project UUID or slug."),
  }).strict()
);

const getRunsListSchema = defineSchema((v) =>
  v.object({
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Project UUID or slug. Omit to list runs across the person's projects."),
    status: v.array(v.string().min(1).max(64)).max(16).optional(),
    conversation_id: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Only without project_reference."),
    sort_by: v.enum(["created_at", "status", "duration"]).optional(),
    sort_order: v.enum(["asc", "desc"]).optional(),
    ...pageFields(v),
  }).strict()
);

const getConversationsListSchema = defineSchema((v) =>
  v.object({
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Project UUID or slug. Omit to list across the person's projects."),
    search: v.string().min(1).max(MAX_SEARCH_CHARS).optional(),
    sort_by: v.enum(["updated_at", "created_at", "title", "message_count"]).optional(),
    sort_order: v.enum(["asc", "desc"]).optional(),
    ...pageFields(v),
  }).strict()
);

const INBOX_SOURCES = ["invitations", "access_notifications", "input_requests"] as const;
const INPUT_REQUEST_STATUSES = ["open", "submitted", "cancelled", "expired"] as const;

const getInboxReadSchema = defineSchema((v) =>
  v.object({
    source: v.enum(INBOX_SOURCES).describe(
      "invitations: pending invitations. access_notifications: access the person was given. input_requests: questions and approvals waiting on a person.",
    ),
    account_id: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("input_requests: the account to read. access_notifications: optional filter."),
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("input_requests only: read one project instead of an account."),
    conversation_id: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("input_requests only: read one conversation."),
    run_id: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("input_requests only: read one run."),
    status: v.enum(INPUT_REQUEST_STATUSES).optional().describe("input_requests only."),
    read: v.boolean().optional().describe("access_notifications only: read or unread ones."),
    ...pageFields(v),
  }).strict()
);

const BILLING_SECTIONS = {
  billing_details: "billing-details",
  subscription: "subscription",
  add_on_prices: "subscription/add-on-prices",
  usage: "usage",
  credit_usage: "usage/credits",
  invoices: "invoices",
  credit_balance: "credits/balance",
  credit_packages: "credits/packages",
  credit_transactions: "credits/transactions",
} as const;
type BillingSection = keyof typeof BILLING_SECTIONS;
const BILLING_SECTION_NAMES = Object.keys(BILLING_SECTIONS) as [
  BillingSection,
  ...BillingSection[],
];
const PAGED_BILLING_SECTIONS: ReadonlySet<BillingSection> = new Set([
  "invoices",
  "credit_transactions",
]);

const getBillingReadSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().min(1).max(MAX_REFERENCE_CHARS).describe("Account UUID."),
    section: v.enum(BILLING_SECTION_NAMES).describe(
      "subscription: plan and seats. usage and credit_usage: consumption. credit_balance, credit_packages and credit_transactions: credits. invoices and billing_details: invoicing.",
    ),
    preset: v.enum(["7d", "30d", "90d"]).optional().describe("credit_usage only: the period."),
    ...pageFields(v),
  }).strict()
);

const getAccountMembersListSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().min(1).max(MAX_REFERENCE_CHARS).describe("Account UUID."),
    ...pageFields(v),
  }).strict()
);

type PageInput = { limit?: number; cursor?: string };
type ProjectsSearchInput = PageInput & {
  search?: string;
  account_id?: string;
  access?: "all" | "owned" | "invited" | "shared";
};
type ProjectGetInput = { project_reference: string };
type RunsListInput = PageInput & {
  project_reference?: string;
  status?: string[];
  conversation_id?: string;
  sort_by?: "created_at" | "status" | "duration";
  sort_order?: "asc" | "desc";
};
type ConversationsListInput = PageInput & {
  project_reference?: string;
  search?: string;
  sort_by?: "updated_at" | "created_at" | "title" | "message_count";
  sort_order?: "asc" | "desc";
};
type InboxReadInput = PageInput & {
  source: typeof INBOX_SOURCES[number];
  account_id?: string;
  project_reference?: string;
  conversation_id?: string;
  run_id?: string;
  status?: typeof INPUT_REQUEST_STATUSES[number];
  read?: boolean;
};
type BillingReadInput = PageInput & {
  account_id: string;
  section: BillingSection;
  preset?: "7d" | "30d" | "90d";
};
type AccountMembersListInput = PageInput & { account_id: string };

function inboxPath(input: InboxReadInput): string {
  const page = { limit: input.limit, cursor: input.cursor };
  if (input.source === "invitations") return buildPath("/me/invitations", page);
  if (input.source === "access_notifications") {
    return buildPath("/me/access-notifications", {
      ...page,
      account_id: input.account_id,
      read: input.read,
    });
  }
  const scopes = [
    input.run_id === undefined
      ? undefined
      : `/runs/${requirePathSegment(input.run_id, "run_id")}/input-requests`,
    input.conversation_id === undefined
      ? undefined
      : `/conversations/${
        requirePathSegment(input.conversation_id, "conversation_id")
      }/input-requests`,
    input.project_reference === undefined
      ? undefined
      : `/projects/${
        requirePathSegment(input.project_reference, "project_reference")
      }/input-requests`,
    input.account_id === undefined
      ? undefined
      : `/accounts/${requirePathSegment(input.account_id, "account_id")}/input-requests`,
  ].filter((scope): scope is string => scope !== undefined);
  if (scopes.length !== 1) {
    throw INVALID_ARGUMENT.create({
      detail:
        "input_requests needs exactly one of account_id, project_reference, conversation_id or run_id",
    });
  }
  return buildPath(scopes[0]!, { ...page, status: input.status });
}

/**
 * @internal Create the delegated read tools over the run's delegated API
 * client. Call it only for a run that carries a grant.
 */
export function createHostedDelegatedUserTools(api: HostedDelegatedUserApi): HostToolSet {
  return {
    user_projects_search: tool<ProjectsSearchInput, unknown>({
      id: "user_projects_search",
      description:
        "Find the person's projects across their accounts by name or slug. Use it to find a project before opening it. Returns each project's id, slug, name and account.",
      inputSchema: getProjectsSearchSchema(),
      execute: (input, context) =>
        readJson(
          api,
          buildPath("/projects", {
            search: input.search,
            account_id: input.account_id,
            access: input.access,
            limit: input.limit,
            cursor: input.cursor,
          }),
          context,
        ),
    }),
    user_project_get: tool<ProjectGetInput, unknown>({
      id: "user_project_get",
      description:
        "Read one of the person's projects by UUID or slug, in any of their accounts. Use user_projects_search first when you only have a name.",
      inputSchema: getProjectGetSchema(),
      execute: (input, context) =>
        readJson(
          api,
          `/projects/${requirePathSegment(input.project_reference, "project_reference")}`,
          context,
        ),
    }),
    user_runs_list: tool<RunsListInput, unknown>({
      id: "user_runs_list",
      description:
        "List runs the person can see, across their projects or in one project. Newest first unless sorted.",
      inputSchema: getRunsListSchema(),
      execute: (input, context) => {
        const query = {
          status: input.status,
          sort_by: input.sort_by,
          sort_order: input.sort_order,
          limit: input.limit,
          cursor: input.cursor,
        };
        if (input.project_reference === undefined) {
          return readJson(
            api,
            buildPath("/runs", { ...query, conversation_id: input.conversation_id }),
            context,
          );
        }
        if (input.conversation_id !== undefined) {
          throw INVALID_ARGUMENT.create({
            detail: "conversation_id cannot be combined with project_reference",
          });
        }
        return readJson(
          api,
          buildPath(
            `/projects/${requirePathSegment(input.project_reference, "project_reference")}/runs`,
            query,
          ),
          context,
        );
      },
    }),
    user_conversations_list: tool<ConversationsListInput, unknown>({
      id: "user_conversations_list",
      description:
        "List the person's conversations, across their projects or in one project, optionally matching a search text.",
      inputSchema: getConversationsListSchema(),
      execute: (input, context) =>
        readJson(
          api,
          buildPath("/conversations", {
            project_reference: input.project_reference,
            search: input.search,
            sort_by: input.sort_by,
            sort_order: input.sort_order,
            limit: input.limit,
            cursor: input.cursor,
          }),
          context,
        ),
    }),
    user_inbox_read: tool<InboxReadInput, unknown>({
      id: "user_inbox_read",
      description:
        "Read the person's inbox: pending invitations, access notifications, or input requests waiting in an account, project, conversation or run. Read only: it does not answer or dismiss anything.",
      inputSchema: getInboxReadSchema(),
      execute: (input, context) => readJson(api, inboxPath(input), context),
    }),
    user_billing_read: tool<BillingReadInput, unknown>({
      id: "user_billing_read",
      description:
        "Read one billing section of an account the person belongs to: plan and seats, usage, credits or invoices. Read only: it cannot buy or change anything.",
      inputSchema: getBillingReadSchema(),
      execute: (input, context) => {
        const paged = PAGED_BILLING_SECTIONS.has(input.section);
        return readJson(
          api,
          buildPath(
            `/accounts/${requirePathSegment(input.account_id, "account_id")}/${
              BILLING_SECTIONS[input.section]
            }`,
            {
              ...(input.section === "credit_usage" ? { preset: input.preset } : {}),
              ...(paged ? { limit: input.limit, cursor: input.cursor } : {}),
            },
          ),
          context,
        );
      },
    }),
    user_account_members_list: tool<AccountMembersListInput, unknown>({
      id: "user_account_members_list",
      description: "List the members of an account the person belongs to, with their roles.",
      inputSchema: getAccountMembersListSchema(),
      execute: (input, context) =>
        readJson(
          api,
          buildPath(`/accounts/${requirePathSegment(input.account_id, "account_id")}/members`, {
            limit: input.limit,
            cursor: input.cursor,
          }),
          context,
        ),
    }),
  };
}

/**
 * Resolves the project a person named, as that person. Rejects when no single
 * project matches or the API refuses the read.
 */
export type HostedDelegatedProjectReferenceResolver = (input: {
  projectReference: string;
  abortSignal?: AbortSignal;
}) => Promise<ConfirmedAgentProjectContextSwitch>;

function ownString(source: unknown, key: string): string | undefined {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor && typeof descriptor.value === "string"
    ? descriptor.value
    : undefined;
}

function ownValue(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function projectIdentity(project: unknown): ConfirmedAgentProjectContextSwitch | null {
  return normalizeAgentProjectIdentity(ownString(project, "id"), ownString(project, "slug"));
}

async function searchProjectsByName(
  api: HostedDelegatedUserApi,
  name: string,
  abortSignal: AbortSignal | undefined,
): Promise<unknown[]> {
  const wanted = name.toLowerCase();
  const matches: unknown[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < NAME_SEARCH_MAX_PAGES; page++) {
    const result = await getJson(
      api,
      buildPath("/projects", { search: name, limit: MAX_PAGE_SIZE, cursor }),
      abortSignal,
    );
    if (result.status < 200 || result.status > 299) throw apiFailure(result.status);
    const data = ownValue(result.body, "data");
    const next = ownValue(ownValue(result.body, "page_info"), "next");
    // A name is judged unique, or missing, only on the whole result.
    if (!Array.isArray(data) || (next !== null && typeof next !== "string")) {
      throw new Error("Project lookup response did not include its projects and next page");
    }
    for (const project of data) {
      if (ownString(project, "name")?.trim().toLowerCase() === wanted) matches.push(project);
    }
    if (!next) return matches;
    if (seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error(
    `Too many projects match "${name}" to tell which one is meant. Pass the project slug.`,
  );
}

/**
 * @internal Create the resolver that turns a project UUID, slug or name into
 * one confirmed project identity, read as the person through the delegated
 * API client. A UUID or slug is read directly (the `projects.open` capability,
 * which the API audits with its target); anything else is matched by exact
 * name among the person's projects.
 */
export function createHostedDelegatedProjectReferenceResolver(
  api: HostedDelegatedUserApi,
): HostedDelegatedProjectReferenceResolver {
  return async ({ projectReference, abortSignal }) => {
    const reference = normalizeAgentProjectReference(projectReference);
    if (!reference || reference === "." || reference === "..") {
      throw new TypeError(INVALID_AGENT_PROJECT_REFERENCE_MESSAGE);
    }

    const direct = await getJson(api, `/projects/${encodeURIComponent(reference)}`, abortSignal);
    if (direct.status >= 200 && direct.status <= 299) {
      const identity = projectIdentity(direct.body);
      // The answer must name the project that was asked for.
      if (
        !identity ||
        (identity.projectId !== reference &&
          identity.projectSlug?.toLowerCase() !== reference.toLowerCase())
      ) {
        throw new Error("Project lookup response did not confirm the requested project identity");
      }
      return identity;
    }
    if (direct.status !== 404) throw apiFailure(direct.status);

    const matches = await searchProjectsByName(api, reference, abortSignal);
    if (matches.length === 0) {
      throw new Error(`No project "${reference}" was found among the person's projects.`);
    }
    if (matches.length > 1) {
      const slugs = matches.map((project) => ownString(project, "slug") ?? "unknown").join(", ");
      throw new Error(
        `More than one project is named "${reference}" (${slugs}). Pass the slug of the one to open.`,
      );
    }
    const identity = projectIdentity(matches[0]);
    if (!identity) {
      throw new Error("Project lookup response did not include a valid project identity");
    }
    return identity;
  };
}
