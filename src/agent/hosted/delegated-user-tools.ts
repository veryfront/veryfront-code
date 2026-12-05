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
 * The phase 2 tools (a schedule read and the low-risk writes) exist only when
 * the grant names their capability. Each write sends exactly the body the
 * API's guard for that capability admits, and its result says what changed
 * and how the person can undo it.
 *
 * `user_agent_create` needs the person's approval. The API answers
 * `approval-required` and shows the person a card; the tool waits on the
 * run's approval status route until the person decides or the card lapses,
 * and never treats chat text as an approval.
 *
 * @module agent/hosted/delegated-user-tools
 */

import { defineSchema } from "#veryfront/schemas/index.ts";
import type { SchemaValidator } from "#veryfront/extensions/schema/index.ts";
import { type HostToolSet, tool, type ToolExecutionContext } from "#veryfront/tool";
import { INVALID_ARGUMENT } from "#veryfront/errors";
import { createToolApprovalRefusal, type ToolApprovalRefusal } from "#veryfront/tool/approval.ts";
import { readResponseTextPrefix } from "#veryfront/utils/response-body.ts";
import { sleep } from "#veryfront/utils/sleep.ts";
import { hasProjectIdentityControlCharacters } from "#veryfront/utils/project-identity.ts";

import {
  type ConfirmedAgentProjectContextSwitch,
  INVALID_AGENT_PROJECT_REFERENCE_MESSAGE,
  normalizeAgentProjectIdentity,
  normalizeAgentProjectReference,
} from "../project/context.ts";
import {
  delegatedResponseStatus,
  type HostedDelegatedUserApiClient,
  isToolCallIdHeaderValue,
} from "./delegated-user-credential.ts";

/** The part of the delegated API client the tools use. */
export type HostedDelegatedUserApi = Pick<
  HostedDelegatedUserApiClient,
  "request" | "sendJson" | "capabilities" | "runId"
>;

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

/**
 * The phase 2 tools, each offered only when the grant names its capability:
 * `user_schedules_list` (`schedules.list`), `user_project_create`
 * (`projects.create`), `user_schedule_set_status` (`schedules.activate` or
 * `schedules.pause`), `user_input_request_answer` (`input_requests.answer`)
 * and `user_agent_create` (`agents.create`, with `approvals.read` to follow
 * the approval).
 */
export const HOSTED_DELEGATED_USER_CAPABILITY_TOOL_NAMES = [
  "user_schedules_list",
  "user_project_create",
  "user_schedule_set_status",
  "user_input_request_answer",
  "user_agent_create",
] as const;

/**
 * The API's own card lifetime, used when it names no expiry. The wait never
 * runs past this long after the card opened, whatever `expires_at` says, so
 * the run's tool deadline below stays bounded.
 */
const APPROVAL_DEFAULT_DECISION_MS = 10 * 60_000;
/** Reads past the card's expiry, so the API can write `expired` on read and clocks may differ. */
const APPROVAL_EXPIRY_GRACE_MS = 15_000;
/**
 * Once the person approved, the action runs. The API reports an execution it
 * never recorded as `unknown` after 5 minutes, so the wait ends after that.
 */
const APPROVAL_EXECUTION_WAIT_MS = 6 * 60_000;
/** Room for the create request and the last status read around the wait. */
const APPROVAL_REQUEST_ALLOWANCE_MS = 2 * 60_000;

/**
 * Absolute tool-running cap for a tool that waits on an approval card: the
 * card's longest life, the read grace, the post-approval execution allowance
 * and room for the requests. The tool ends its own wait before this; the
 * cap is the run's backstop under strict stream lifecycle deadlines, where
 * the general tool cap (5 minutes by default) would end the run, and cancel
 * the card, while the person is still deciding.
 */
export const HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS = APPROVAL_DEFAULT_DECISION_MS +
  APPROVAL_EXPIRY_GRACE_MS + APPROVAL_EXECUTION_WAIT_MS + APPROVAL_REQUEST_ALLOWANCE_MS;

/**
 * Waits up to the card's expiry, so the run's tool deadline must allow it.
 * Hosted runs offer each platform tool under its bare name and its
 * `veryfront__` name (the only one left when a project tool takes the bare
 * name), so both are listed.
 */
export const HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES = [
  "user_agent_create",
  "veryfront__user_agent_create",
] as const;

/** Per-tool absolute caps for the run's stream watchdog, one per offered name. */
export const HOSTED_DELEGATED_USER_TOOL_RUNNING_TIMEOUT_MS_BY_TOOL_NAME: Readonly<
  Record<string, number>
> = Object.freeze(
  Object.fromEntries(
    HOSTED_DELEGATED_USER_LONG_RUNNING_TOOL_NAMES.map((name) => [
      name,
      HOSTED_DELEGATED_USER_APPROVAL_TOOL_RUNNING_TIMEOUT_MS,
    ]),
  ),
);

/** Clock and timer of the approval wait. Tests replace them. */
export type HostedDelegatedUserToolsOptions = {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
};

/** Name of one delegated tool. */
export type HostedDelegatedUserToolName =
  | typeof HOSTED_DELEGATED_USER_TOOL_NAMES[number]
  | typeof HOSTED_DELEGATED_USER_CAPABILITY_TOOL_NAMES[number];

/** A JSON body larger than this is refused instead of truncated into invalid JSON. */
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_PAGE_SIZE = 100;
const MAX_SCHEDULE_PAGE_SIZE = 200;
const MAX_PROJECT_NAME_CHARS = 255;
const MAX_PROJECT_DESCRIPTION_CHARS = 2000;
/** A refusal body is read only for its `detail`. */
const MAX_REFUSAL_BYTES = 16 * 1024;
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
  const status = delegatedResponseStatus(response);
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

/**
 * The API's own words for a delegated refusal, matched to say plainly why a
 * change did not happen. The API names the refusal only in `detail`.
 */
const WRITE_REFUSALS: ReadonlyArray<[prefix: string, message: string]> = [
  [
    "This route is not available to a delegated grant",
    "Veryfront does not let the agent make this change for the person yet (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "Delegated write capabilities are not enabled",
    "Changes by the agent on the person's behalf are turned off in Veryfront right now (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "This delegated grant does not carry",
    "The agent was not given this action in this chat (403). Nothing changed. The person can make it themselves in Studio.",
  ],
  [
    "This request body is not one",
    "Veryfront refused the request because the agent may not send these fields (403). Nothing changed.",
  ],
];

/** A refusal's problem body, read only for its own fields, or undefined. */
async function readRefusalProblem(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    const prefix = await readResponseTextPrefix(response, MAX_REFUSAL_BYTES, abortSignal);
    if (prefix.truncated) return undefined;
    return JSON.parse(prefix.text) as unknown;
  } catch {
    return undefined;
  }
}

/** A refused change (403), told plainly from the API's `detail`. */
function forbiddenWriteFailure(problem: unknown): Error {
  const detail = ownValue(problem, "detail");
  const known = typeof detail === "string"
    ? WRITE_REFUSALS.find(([prefix]) => detail.startsWith(prefix))
    : undefined;
  return new Error(
    known?.[1] ??
      "The Veryfront API refused this change (403). The person may not have permission for it. Nothing changed.",
  );
}

/**
 * A failed change, for the model. It says whether anything changed and never
 * echoes the API body, a header or a credential.
 */
async function writeFailure(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<Error> {
  const status = delegatedResponseStatus(response);
  if (status === 403) {
    return forbiddenWriteFailure(await readRefusalProblem(response, abortSignal));
  }
  cancelWithoutWaiting(response);
  if (status === 401) {
    return new Error(
      "The agent can no longer act for the person in this chat (401). Nothing changed.",
    );
  }
  if (status === 404) {
    return new Error("The Veryfront API found nothing for this reference (404). Nothing changed.");
  }
  if (status === 400 || status === 409 || status === 422) {
    return new Error(
      `The Veryfront API rejected this change (${status}). Check the input. Nothing changed.`,
    );
  }
  if (status === 429) {
    return new Error(
      "The Veryfront API rate limit was reached (429). Nothing changed. Try again later.",
    );
  }
  return new Error(
    `The Veryfront API request failed (${status}). The change may or may not have been applied: read it back before you try again.`,
  );
}

/** Send one JSON change as the person and return the API's answer, whatever its status. */
async function sendWrite(
  api: HostedDelegatedUserApi,
  path: string,
  method: "POST" | "PATCH",
  body: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  idempotencyKey?: string,
  toolCallId?: string,
): Promise<Response> {
  const abortSignal = context?.abortSignal;
  try {
    return await api.sendJson(path, {
      method,
      body,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(toolCallId === undefined ? {} : { toolCallId }),
      ...(abortSignal ? { signal: abortSignal } : {}),
    });
  } catch (error) {
    // A cancelled call keeps its own reason.
    if (abortSignal?.aborted) throw error;
    // The request may have reached the API before the connection failed, so
    // the model must not assume nothing changed. The raw error is not echoed.
    throw new Error(
      "The Veryfront API did not answer this change. The change may or may not have been applied: read it back before you try again.",
    );
  }
}

/** The JSON body of an applied change. A body that cannot be returned does not undo it. */
async function readAppliedBody(
  response: Response,
  abortSignal: AbortSignal | undefined,
): Promise<unknown> {
  try {
    const prefix = await readResponseTextPrefix(response, MAX_RESPONSE_BYTES, abortSignal);
    if (prefix.truncated || prefix.text.length === 0) return undefined;
    return JSON.parse(prefix.text) as unknown;
  } catch {
    return undefined;
  }
}

/** Send one JSON change as the person and return the JSON body of a 2xx answer. */
async function writeJson(
  api: HostedDelegatedUserApi,
  path: string,
  method: "POST" | "PATCH",
  body: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  idempotencyKey?: string,
): Promise<unknown> {
  const abortSignal = context?.abortSignal;
  const response = await sendWrite(api, path, method, body, context, idempotencyKey);
  const status = delegatedResponseStatus(response);
  if (status < 200 || status > 299) {
    throw await writeFailure(response, abortSignal);
  }
  return await readAppliedBody(response, abortSignal);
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

const SCHEDULE_STATUSES = ["active", "paused"] as const;
type ScheduleStatus = typeof SCHEDULE_STATUSES[number];
/** The capability that admits each status, as the API's body guards decide it. */
const SCHEDULE_STATUS_CAPABILITY: Readonly<Record<ScheduleStatus, string>> = {
  active: "schedules.activate",
  paused: "schedules.pause",
};

/** The schedules read pages through at most this many schedules to find one schedule's status. */
const SCHEDULE_LOOKUP_PAGE_SIZE = 100;
const SCHEDULE_LOOKUP_MAX_PAGES = 10;

/**
 * A schedule's status before a change, read through the mapped
 * `schedules.list` read (the API maps no single-schedule read for a
 * delegated grant). Undefined when the grant does not carry that read, the read
 * fails, the schedule is not on the pages read, or its status is neither active
 * nor paused: the caller then offers no undo rather than guessing.
 */
async function readScheduleStatus(
  api: HostedDelegatedUserApi,
  project: string,
  scheduleId: string,
  context: ToolExecutionContext | undefined,
): Promise<ScheduleStatus | undefined> {
  if (!api.capabilities().includes("schedules.list")) return undefined;
  const abortSignal = context?.abortSignal;
  let cursor: string | undefined;
  for (let page = 0; page < SCHEDULE_LOOKUP_MAX_PAGES; page++) {
    let result: DelegatedJson;
    try {
      result = await getJson(
        api,
        buildPath(`/projects/${project}/schedules`, {
          limit: SCHEDULE_LOOKUP_PAGE_SIZE,
          cursor,
        }),
        abortSignal,
      );
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      return undefined;
    }
    if (result.status < 200 || result.status > 299) return undefined;
    const data = ownValue(result.body, "data");
    if (!Array.isArray(data)) return undefined;
    for (const item of data) {
      if (ownValue(item, "id") !== scheduleId) continue;
      return SCHEDULE_STATUSES.find((known) => known === ownValue(item, "status"));
    }
    const next = ownValue(ownValue(result.body, "page_info"), "next");
    if (typeof next !== "string" || next.length === 0 || next === cursor) return undefined;
    cursor = next;
  }
  return undefined;
}

const getSchedulesListSchema = defineSchema((v) =>
  v.object({
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS)
      .describe("Project UUID or slug."),
    status: v.enum(["active", "paused", "deleting"]).optional(),
    sort_by: v.enum(["created_at", "name"]).optional(),
    sort_order: v.enum(["asc", "desc"]).optional(),
    limit: v.number().int().min(1).max(MAX_SCHEDULE_PAGE_SIZE).optional()
      .describe("Items per page, 1 to 200."),
    cursor: v.string().min(1).max(MAX_CURSOR_CHARS).optional()
      .describe("page_info.next from the previous page."),
  }).strict()
);

const getProjectCreateSchema = defineSchema((v) =>
  v.object({
    account_id: v.string().uuid()
      .describe("UUID of the account to create the project in. Required: never guess it."),
    name: v.string().min(1).max(MAX_PROJECT_NAME_CHARS).describe("Project name."),
    slug: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Project slug. Omit to derive it from the name."),
    description: v.string().max(MAX_PROJECT_DESCRIPTION_CHARS).optional(),
  }).strict()
);

function scheduleSetStatusSchema(statuses: readonly [ScheduleStatus, ...ScheduleStatus[]]) {
  return defineSchema((v) =>
    v.object({
      project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS)
        .describe("Project UUID or slug."),
      schedule_id: v.string().min(1).max(MAX_REFERENCE_CHARS)
        .describe("Schedule id from user_schedules_list."),
      status: v.enum(statuses).describe(
        "active: the schedule fires again. paused: it stops firing until it is active again.",
      ),
    }).strict()
  )();
}

const getInputRequestAnswerSchema = defineSchema((v) =>
  v.object({
    input_request_id: v.string().min(1).max(MAX_REFERENCE_CHARS)
      .describe("Input request id from user_inbox_read."),
    values: v.record(
      v.string(),
      v.union([v.string(), v.number(), v.boolean(), v.null(), v.array(v.string())]),
    ).describe(
      "The answer: one value per field the request asks for. A string, number, boolean or null, or a list of option values for a field that allows several.",
    ),
  }).strict()
);

type PageInput = { limit?: number; cursor?: string };
type SchedulesListInput = PageInput & {
  project_reference: string;
  status?: "active" | "paused" | "deleting";
  sort_by?: "created_at" | "name";
  sort_order?: "asc" | "desc";
};
type ProjectCreateInput = {
  account_id: string;
  name: string;
  slug?: string;
  description?: string;
};
type ScheduleSetStatusInput = {
  project_reference: string;
  schedule_id: string;
  status: ScheduleStatus;
};
type InputRequestAnswerInput = {
  input_request_id: string;
  values: Record<string, string | number | boolean | null | string[]>;
};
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

const MAX_AGENT_NAME_CHARS = 255;
const MAX_AGENT_TEXT_CHARS = 2000;
const MAX_AGENT_SYSTEM_PROMPT_CHARS = 32_000;
const MAX_AGENT_REFERENCES = 100;
/** The API's agent id rule. */
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The problem slug of a delegated call that waits for the person's approval. */
const APPROVAL_REQUIRED_SLUG = "approval-required";

/** The first status read follows the card's opening by this long, and each wait doubles to the cap. */
const APPROVAL_POLL_FIRST_MS = 1_000;
const APPROVAL_POLL_MAX_MS = 10_000;
/** After a 429, the next read waits this long. */
const APPROVAL_POLL_RATE_LIMITED_MS = 30_000;

/** Statuses after which the approval changes no more. */
const APPROVAL_FINAL_STATUSES: ReadonlySet<string> = new Set([
  "denied",
  "expired",
  "executed",
  "failed",
  "unknown",
]);
/** Statuses of an approval the person gave, whose action runs or is about to. */
const APPROVAL_APPROVED_STATUSES: ReadonlySet<string> = new Set(["approved", "executing"]);

type ApprovalOutcome =
  | { status: "denied" | "expired" | "executed" | "failed" | "unknown"; result: unknown }
  /** The status route stopped answering for this run: the outcome is not known. */
  | { status: "lost"; approved: boolean }
  /** The wait ran out while the action had been approved, or the card's state never settled. */
  | { status: "timed_out"; approved: boolean };

function parseInstantMs(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

type ApprovalWaitClock = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
};

/**
 * Read the run's approval status route until the approval settles, the card
 * lapses or the wait runs out. Reads back off from 1 to 10 seconds, wait 30
 * seconds after a 429, and stop at once when the call is cancelled.
 */
async function waitForApproval(
  api: HostedDelegatedUserApi,
  approvalId: string,
  expiresAtMs: number | undefined,
  context: ToolExecutionContext | undefined,
  clock: ApprovalWaitClock,
): Promise<ApprovalOutcome> {
  const abortSignal = context?.abortSignal;
  const path = `/runs/${encodeURIComponent(api.runId)}/delegated-approvals/${
    encodeURIComponent(approvalId)
  }`;
  // A card never keeps the wait past the API's own lifetime, so the tool ends
  // before the run's tool cap above.
  const latestDecisionEndsAtMs = clock.now() + APPROVAL_DEFAULT_DECISION_MS;
  const capDecisionEnd = (ms: number | undefined) =>
    ms === undefined ? undefined : Math.min(ms, latestDecisionEndsAtMs);
  let decisionEndsAtMs = capDecisionEnd(expiresAtMs) ?? latestDecisionEndsAtMs;
  let approvedAtMs: number | undefined;
  let delayMs = APPROVAL_POLL_FIRST_MS;
  for (;;) {
    await clock.sleep(delayMs, abortSignal);
    delayMs = Math.min(delayMs * 2, APPROVAL_POLL_MAX_MS);
    let read: DelegatedJson | undefined;
    try {
      read = await getJson(api, path, abortSignal);
    } catch (error) {
      if (abortSignal?.aborted) throw error;
      // A failed read is tried again until the wait runs out.
      read = undefined;
    }
    if (read !== undefined && read.status >= 200 && read.status <= 299) {
      const status = ownValue(read.body, "status");
      if (typeof status === "string" && APPROVAL_FINAL_STATUSES.has(status)) {
        return {
          status: status as "denied" | "expired" | "executed" | "failed" | "unknown",
          result: ownValue(read.body, "result"),
        };
      }
      if (typeof status === "string" && APPROVAL_APPROVED_STATUSES.has(status)) {
        approvedAtMs ??= clock.now();
      }
      decisionEndsAtMs = capDecisionEnd(parseInstantMs(ownValue(read.body, "expires_at"))) ??
        decisionEndsAtMs;
    } else if (read?.status === 429) {
      delayMs = APPROVAL_POLL_RATE_LIMITED_MS;
    } else if (read !== undefined && read.status >= 400 && read.status <= 499) {
      // The grant ended, lost approvals.read, or the approval is not this run's.
      return { status: "lost", approved: approvedAtMs !== undefined };
    }
    const now = clock.now();
    // Once approved, the execution allowance runs from the approval, not the card's expiry.
    const waitEndsAtMs = approvedAtMs === undefined
      ? decisionEndsAtMs + APPROVAL_EXPIRY_GRACE_MS
      : approvedAtMs + APPROVAL_EXECUTION_WAIT_MS;
    if (now >= waitEndsAtMs) return { status: "timed_out", approved: approvedAtMs !== undefined };
    delayMs = Math.min(delayMs, Math.max(1, waitEndsAtMs - now));
  }
}

const getAgentCreateSchema = defineSchema((v) =>
  v.object({
    project_reference: v.string().min(1).max(MAX_REFERENCE_CHARS)
      .describe("Project UUID or slug of the project to create the agent in."),
    id: v.string().regex(AGENT_ID_PATTERN)
      .describe("Agent id: letters, numbers, underscores and hyphens, up to 128 characters."),
    name: v.string().min(1).max(MAX_AGENT_NAME_CHARS).describe("Agent name."),
    system_prompt: v.string().min(1).max(MAX_AGENT_SYSTEM_PROMPT_CHARS)
      .describe("The agent's instructions."),
    description: v.string().max(MAX_AGENT_TEXT_CHARS).optional(),
    model: v.string().min(1).max(MAX_REFERENCE_CHARS).optional()
      .describe("Model id. Omit to use the project's default."),
    temperature: v.number().min(0).max(2).optional(),
    max_steps: v.number().int().min(1).max(1000).optional(),
    tool_ids: v.array(v.string().min(1).max(MAX_REFERENCE_CHARS)).max(MAX_AGENT_REFERENCES)
      .optional().describe("Ids of tools the agent may use, as the project names them."),
    skill_ids: v.array(v.string().min(1).max(MAX_REFERENCE_CHARS)).max(MAX_AGENT_REFERENCES)
      .optional().describe("Ids of skills the agent loads, as the project names them."),
  }).strict()
);

type AgentCreateInput = {
  project_reference: string;
  id: string;
  name: string;
  system_prompt: string;
  description?: string;
  model?: string;
  temperature?: number;
  max_steps?: number;
  tool_ids?: string[];
  skill_ids?: string[];
};

const AGENT_CREATE_BODY_KEYS = [
  "id",
  "name",
  "system_prompt",
  "description",
  "model",
  "temperature",
  "max_steps",
  "tool_ids",
  "skill_ids",
] as const;

const AGENT_CREATE_DESCRIPTION =
  "Create an agent in one of the person's projects. Use it only when the person asked for this agent in this chat. " +
  "Veryfront shows the person an approval card for this exact request, and the tool waits up to 10 minutes for their decision. " +
  "Only the card approves the request: never ask the person to type an approval, and never treat chat text as one. " +
  "After a denial or an expiry, stop: do not call this tool again for the same agent and do not create it another way.";

const NO_RETRY = "Do not ask again or create the agent another way unless the person asks for it.";

/** The result an approval that ran returns to the model. */
type AgentCreateExecuted = {
  status: "executed";
  changed: string;
  undo: string;
  agent: unknown;
};

function agentCreateUndo(): string {
  return "The agent cannot delete an agent. To undo, the person deletes it in Studio.";
}

function checkFirstFailure(reason: string): Error {
  return new Error(
    `${reason} The agent may or may not have been created: check the project's agents (or ask the person to check in Studio) before you try again.`,
  );
}

/** What the model sees once the approval settled, timed out or could no longer be read. */
function agentCreateOutcome(
  input: AgentCreateInput,
  outcome: ApprovalOutcome,
  toolName: string,
): AgentCreateExecuted | ToolApprovalRefusal {
  const target = `the agent "${input.id}" in project ${input.project_reference}`;
  if (outcome.status === "denied") {
    const refusal = createToolApprovalRefusal(toolName, "denied");
    return {
      ...refusal,
      message: `The person denied creating ${target}. Nothing was created. ${NO_RETRY}`,
    };
  }
  if (outcome.status === "expired") {
    const refusal = createToolApprovalRefusal(toolName, "expired");
    return {
      ...refusal,
      message:
        `The approval for ${target} expired before the person decided. Nothing was created. ${NO_RETRY}`,
    };
  }
  if (outcome.status === "executed" || outcome.status === "failed") {
    const httpStatus = ownValue(outcome.result, "http_status");
    if (
      outcome.status === "executed" && typeof httpStatus === "number" && httpStatus >= 200 &&
      httpStatus <= 299
    ) {
      return {
        status: "executed",
        changed: `Created ${target} after the person approved it.`,
        undo: agentCreateUndo(),
        agent: ownValue(outcome.result, "body"),
      };
    }
    if (typeof httpStatus === "number" && httpStatus >= 400 && httpStatus <= 499) {
      throw checkFirstFailure(
        `The person approved creating ${target}, but Veryfront refused it when it ran (${httpStatus}), so it was most likely not created.`,
      );
    }
    throw checkFirstFailure(
      `The person approved creating ${target}, but Veryfront did not record that it succeeded.`,
    );
  }
  if (outcome.status === "unknown") {
    throw checkFirstFailure(
      `The person approved creating ${target}, but Veryfront does not know whether it ran.`,
    );
  }
  if (outcome.status === "lost") {
    throw checkFirstFailure(
      `The agent can no longer follow the approval for ${target}${
        outcome.approved ? " after the person approved it" : ""
      }.`,
    );
  }
  if (outcome.status === "timed_out" && outcome.approved) {
    throw checkFirstFailure(
      `The person approved creating ${target}, but it did not finish in time.`,
    );
  }
  throw checkFirstFailure(`The approval for ${target} did not settle in time.`);
}

/**
 * Create an agent as the person. The API asks the person to approve the exact
 * request on a card and answers `approval-required`; the tool then waits for
 * the decision and the action's result on the run's approval status route.
 */
async function createAgentWithApproval(
  api: HostedDelegatedUserApi,
  input: AgentCreateInput,
  context: ToolExecutionContext | undefined,
  clock: ApprovalWaitClock,
  toolName: string,
): Promise<AgentCreateExecuted | ToolApprovalRefusal> {
  const abortSignal = context?.abortSignal;
  const project = requirePathSegment(input.project_reference, "project_reference");
  // The keys of the createAgent contract this tool offers, nothing else.
  const body: Record<string, unknown> = {};
  for (const key of AGENT_CREATE_BODY_KEYS) {
    if (input[key] !== undefined) body[key] = input[key];
  }
  const toolCallId = context?.toolCallId;
  // One Idempotency-Key per request, kept across the 401 retry.
  const response = await sendWrite(
    api,
    `/projects/${project}/agents`,
    "POST",
    body,
    context,
    crypto.randomUUID(),
    // The header names the call; an id it cannot carry is left out, not refused.
    isToolCallIdHeaderValue(toolCallId) ? toolCallId : undefined,
  );
  const status = delegatedResponseStatus(response);
  if (status >= 200 && status <= 299) {
    // Veryfront ran it without a card.
    return {
      status: "executed",
      changed: `Created the agent "${input.id}" in project ${input.project_reference}.`,
      undo: agentCreateUndo(),
      agent: await readAppliedBody(response, abortSignal),
    };
  }
  if (status !== 403) throw await writeFailure(response, abortSignal);
  const problem = await readRefusalProblem(response, abortSignal);
  const approvalId = ownValue(problem, "approval_id");
  if (
    ownValue(problem, "slug") !== APPROVAL_REQUIRED_SLUG || typeof approvalId !== "string" ||
    !UUID_PATTERN.test(approvalId)
  ) {
    throw forbiddenWriteFailure(problem);
  }
  const outcome = await waitForApproval(
    api,
    approvalId,
    parseInstantMs(ownValue(problem, "expires_at")),
    context,
    clock,
  );
  return agentCreateOutcome(input, outcome, toolName);
}

/**
 * The phase 2 tools the grant's capabilities allow. Each write's body has
 * exactly the keys the API's guard for its capability admits.
 */
function createCapabilityTools(
  api: HostedDelegatedUserApi,
  options: HostedDelegatedUserToolsOptions,
): HostToolSet {
  const granted = new Set(api.capabilities());
  const tools: HostToolSet = {};
  /**
   * The tool set is built once per run. A renewed grant that no longer names
   * a capability stops its tool here, before any call. A capability that only
   * a renewed grant names is not offered until the next run.
   */
  const requireStillGranted = (capability: string) => {
    if (!api.capabilities().includes(capability)) {
      throw new Error(
        "The agent is no longer given this action in this chat. Nothing changed. The person can make it themselves in Studio.",
      );
    }
  };

  if (granted.has("schedules.list")) {
    tools.user_schedules_list = tool<SchedulesListInput, unknown>({
      id: "user_schedules_list",
      description:
        "List the schedules of one of the person's projects, with each schedule's id and status. Read only.",
      inputSchema: getSchedulesListSchema(),
      execute: (input, context) => {
        requireStillGranted("schedules.list");
        return readJson(
          api,
          buildPath(
            `/projects/${
              requirePathSegment(input.project_reference, "project_reference")
            }/schedules`,
            {
              status: input.status,
              sort_by: input.sort_by,
              sort_order: input.sort_order,
              limit: input.limit,
              cursor: input.cursor,
            },
          ),
          context,
        );
      },
    });
  }

  if (granted.has("projects.create")) {
    tools.user_project_create = tool<ProjectCreateInput, unknown>({
      id: "user_project_create",
      description:
        "Create a project for the person in one of their accounts. Use it only when the person asked for a new project in this chat. The change is made at once.",
      inputSchema: getProjectCreateSchema(),
      execute: async (input, context) => {
        requireStillGranted("projects.create");
        // The keys of the projects.create guard, account_id always included.
        const body: Record<string, unknown> = { account_id: input.account_id, name: input.name };
        if (input.slug !== undefined) body.slug = input.slug;
        if (input.description !== undefined) body.description = input.description;
        const project = await writeJson(api, "/projects", "POST", body, context);
        return {
          changed: `Created the project "${input.name}" in account ${input.account_id}.`,
          undo:
            "The agent cannot remove a project. To undo, the person moves the project to trash in Studio.",
          project,
        };
      },
    });
  }

  const statuses = SCHEDULE_STATUSES.filter((status) =>
    granted.has(SCHEDULE_STATUS_CAPABILITY[status])
  );
  if (statuses.length > 0) {
    tools.user_schedule_set_status = tool<ScheduleSetStatusInput, unknown>({
      id: "user_schedule_set_status",
      description: `Set a schedule of one of the person's projects to ${
        statuses.join(" or ")
      }. Use it only when the person asked for it in this chat. It changes nothing else about the schedule.`,
      inputSchema: scheduleSetStatusSchema(
        statuses as [ScheduleStatus, ...ScheduleStatus[]],
      ),
      execute: async (input, context) => {
        if (!statuses.includes(input.status)) {
          throw INVALID_ARGUMENT.create({
            detail: `status must be ${statuses.join(" or ")}`,
          });
        }
        requireStillGranted(SCHEDULE_STATUS_CAPABILITY[input.status]);
        const project = requirePathSegment(input.project_reference, "project_reference");
        const scheduleId = requirePathSegment(input.schedule_id, "schedule_id");
        const target = `schedule ${input.schedule_id} in project ${input.project_reference}`;
        // Read before the change, so undo restores what was there rather than the opposite.
        const previous = await readScheduleStatus(api, project, scheduleId, context);
        // Exactly { status }: the schedules.activate and schedules.pause guards admit nothing else.
        // Sent even when the read already shows the requested status: a change made after the read
        // must not leave the schedule in another status while the tool reports it as set.
        const schedule = await writeJson(
          api,
          `/projects/${project}/schedules/${scheduleId}`,
          "PATCH",
          { status: input.status },
          context,
        );
        if (previous === input.status) {
          return {
            changed: `No change: the ${target} was already ${previous}.`,
            undo: "Nothing changed, so there is nothing to undo.",
            previous_status: previous,
            schedule,
          };
        }
        if (previous === undefined) {
          return {
            changed: `The ${target} is now ${input.status}.`,
            undo:
              "Its previous status could not be read, so the agent offers no undo. The person can check the schedule in Studio.",
            schedule,
          };
        }
        return {
          changed: `The ${target} was ${previous} and is now ${input.status}.`,
          undo: statuses.includes(previous)
            ? `To undo, set its status back to ${previous} with user_schedule_set_status.`
            : `To undo, the person sets its status back to ${previous} in Studio.`,
          previous_status: previous,
          schedule,
        };
      },
    });
  }

  if (granted.has("input_requests.answer")) {
    tools.user_input_request_answer = tool<InputRequestAnswerInput, unknown>({
      id: "user_input_request_answer",
      description:
        "Answer an open input request in the person's inbox, as the person. Use it only when the person told you the answer in this chat. Veryfront refuses requests that only certain people may answer and requests of this run.",
      inputSchema: getInputRequestAnswerSchema(),
      execute: async (input, context) => {
        requireStillGranted("input_requests.answer");
        const requestId = requirePathSegment(input.input_request_id, "input_request_id");
        // Exactly { values }: the input_requests.answer guard admits nothing else.
        // The route requires an Idempotency-Key: one per answer, kept across the 401 retry.
        const response = await writeJson(
          api,
          `/input-requests/${requestId}/responses`,
          "POST",
          { values: input.values },
          context,
          crypto.randomUUID(),
        );
        return {
          changed: `Answered the input request ${input.input_request_id}.`,
          undo:
            "A submitted answer cannot be undone. Tell the person if the answer was wrong so they can follow up.",
          response,
        };
      },
    });
  }

  // The wait reads the approval with approvals.read, so the tool needs both.
  if (granted.has("agents.create") && granted.has("approvals.read")) {
    const clock: ApprovalWaitClock = {
      now: options.now ?? Date.now,
      sleep: options.sleep ?? ((ms, signal) => sleep(ms, signal)),
    };
    // The name the call was made under: a refusal names `veryfront__user_agent_create`
    // when a project tool took the bare name. The alias calls `execute` on its own
    // copy, so `this.id` is that name, as for the factory's approval gate.
    const callNames = new WeakMap<object, string>();
    const definition = tool<AgentCreateInput, unknown>({
      id: "user_agent_create",
      description: AGENT_CREATE_DESCRIPTION,
      inputSchema: getAgentCreateSchema(),
      execute: (input, context) => {
        requireStillGranted("agents.create");
        requireStillGranted("approvals.read");
        const toolName = (context && callNames.get(context)) ?? "user_agent_create";
        return createAgentWithApproval(api, input, context, clock, toolName);
      },
    });
    const definitionExecute = definition.execute;
    tools.user_agent_create = {
      ...definition,
      execute(
        this: { id?: unknown } | undefined,
        input: AgentCreateInput,
        context?: ToolExecutionContext,
      ) {
        const toolName = typeof this?.id === "string" && this.id.length > 0
          ? this.id
          : "user_agent_create";
        // A per-call view of the context that carries the name; reads fall through to it.
        const callContext: ToolExecutionContext = Object.create(context ?? null);
        callNames.set(callContext, toolName);
        return definitionExecute.call(this, input, callContext);
      },
    };
  }

  return tools;
}

/**
 * @internal Create the delegated tools over the run's delegated API client:
 * the phase 1 reads, and each phase 2 tool whose capability the grant names.
 * Call it only for a run that carries a grant.
 */
export function createHostedDelegatedUserTools(
  api: HostedDelegatedUserApi,
  options: HostedDelegatedUserToolsOptions = {},
): HostToolSet {
  return {
    ...createCapabilityTools(api, options),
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
