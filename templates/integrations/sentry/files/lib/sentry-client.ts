function getEnv(key: string): string | undefined {
  const { Deno, process } = globalThis as typeof globalThis & {
    Deno?: { env: { get(key: string): string | undefined } };
    process?: { env?: Record<string, string | undefined> };
  };
  if (typeof Deno !== "undefined") return Deno.env.get(key);

  if (typeof process !== "undefined" && process.env) return process.env[key];

  return undefined;
}

function getApiKey(): string | undefined {
  return getEnv("SENTRY_AUTH_TOKEN");
}

function getOrg(): string | undefined {
  return getEnv("SENTRY_ORG");
}

const SENTRY_API_BASE_URL = "https://sentry.io/api/0";

export interface Organization {
  id: string;
  slug: string;
  name: string;
  dateCreated: string;
  status: {
    id: string;
    name: string;
  };
  avatar?: {
    avatarType: string;
    avatarUuid: string | null;
  };
  features: string[];
}

export interface Project {
  id: string;
  slug: string;
  name: string;
  platform?: string;
  dateCreated: string;
  isBookmarked: boolean;
  isMember: boolean;
  features: string[];
  firstEvent: string | null;
  firstTransactionEvent: boolean;
  access: string[];
  hasAccess: boolean;
  hasCustomMetrics: boolean;
  hasMinifiedStackTrace: boolean;
  hasMonitors: boolean;
  hasProfiles: boolean;
  hasReplays: boolean;
  hasSessions: boolean;
  team?: {
    id: string;
    name: string;
    slug: string;
  };
  teams: Array<{
    id: string;
    name: string;
    slug: string;
  }>;
  eventProcessing: {
    symbolicationDegraded: boolean;
  };
  status: string;
}

export interface Issue {
  id: string;
  shareId: string | null;
  shortId: string;
  title: string;
  culprit: string;
  permalink: string;
  logger: string | null;
  level: string;
  status: string;
  statusDetails: Record<string, unknown>;
  substatus: string | null;
  isPublic: boolean;
  platform: string;
  project: {
    id: string;
    name: string;
    slug: string;
    platform: string;
  };
  type: string;
  metadata: {
    value?: string;
    type?: string;
    filename?: string;
    function?: string;
    title?: string;
  };
  numComments: number;
  assignedTo: {
    id: string;
    name: string;
    type: string;
  } | null;
  isBookmarked: boolean;
  isSubscribed: boolean;
  subscriptionDetails: {
    reason?: string;
  } | null;
  hasSeen: boolean;
  annotations: string[];
  isUnhandled: boolean;
  count: string;
  userCount: number;
  firstSeen: string;
  lastSeen: string;
  stats?: {
    "24h": Array<[number, number]>;
  };
}

export interface Event {
  id: string;
  groupID: string;
  eventID: string;
  projectID: string;
  size: number;
  platform: string;
  message: string;
  dateCreated: string;
  dateReceived: string;
  user: {
    id?: string;
    email?: string;
    username?: string;
    ip_address?: string;
  } | null;
  entries: Array<{
    type: string;
    data: unknown;
  }>;
  contexts: Record<string, unknown>;
  tags: Array<{
    key: string;
    value: string;
  }>;
  errors: Array<{
    type: string;
    message: string;
  }>;
}

function getRequiredOrg(): string {
  const org = getOrg();
  if (org) return org;

  throw new Error(
    "Sentry organization not configured. Please set SENTRY_ORG environment variable.",
  );
}

async function sentryResponse(
  endpoint: string,
  options: RequestInit = {},
): Promise<Response> {
  const authToken = getApiKey();
  if (!authToken) {
    throw new Error(
      "Not authenticated with Sentry. Please set SENTRY_AUTH_TOKEN.",
    );
  }

  const response = await fetch(`${SENTRY_API_BASE_URL}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error: { detail?: string } = await response.json().catch(() => ({}));
    throw new Error(
      error.detail ??
        `Sentry API error: ${response.status} ${response.statusText}`,
    );
  }

  return response;
}

async function sentryFetch<T>(
  endpoint: string,
  options: RequestInit = {},
): Promise<T> {
  return (await sentryResponse(endpoint, options)).json();
}

/**
 * Read the next-page cursor from a Sentry Link header. Sentry always sends a
 * next link and marks the last page with results="false".
 */
export function nextPageCursor(link: string | null): string | undefined {
  for (const part of (link ?? "").split(/,\s*(?=<)/)) {
    if (!/;\s*rel="next"/.test(part)) continue;
    if (/;\s*results="false"/.test(part)) return undefined;
    return /;\s*cursor="([^"]+)"/.exec(part)?.[1];
  }
  return undefined;
}

export function listOrganizations(): Promise<Organization[]> {
  return sentryFetch<Organization[]>("/organizations/");
}

export function listProjects(): Promise<Project[]> {
  const org = getRequiredOrg();
  return sentryFetch<Project[]>(`/organizations/${org}/projects/`);
}

export function getProject(projectSlug: string): Promise<Project> {
  const org = getRequiredOrg();
  return sentryFetch<Project>(`/projects/${org}/${projectSlug}/`);
}

export function listIssues(
  projectSlug: string,
  options: {
    query?: string;
    status?: "resolved" | "unresolved" | "ignored";
    sort?: "date" | "new" | "freq" | "priority" | "user";
    limit?: number;
  } = {},
): Promise<Issue[]> {
  const org = getRequiredOrg();
  const params = new URLSearchParams({ project: projectSlug });

  if (options.query) params.append("query", options.query);
  if (options.status) params.append("query", `is:${options.status}`);
  if (options.sort) params.append("sort", options.sort);
  if (options.limit) params.append("limit", options.limit.toString());

  return sentryFetch<Issue[]>(
    `/organizations/${org}/issues/?${params.toString()}`,
  );
}

export function getIssue(issueId: string): Promise<Issue> {
  return sentryFetch<Issue>(`/issues/${issueId}/`);
}

export function resolveIssue(issueId: string): Promise<Issue> {
  return sentryFetch<Issue>(`/issues/${issueId}/`, {
    method: "PUT",
    body: JSON.stringify({ status: "resolved" }),
  });
}

export function listEvents(
  issueId: string,
  limit: number = 10,
): Promise<Event[]> {
  const params = new URLSearchParams({ limit: limit.toString() });
  return sentryFetch<Event[]>(
    `/issues/${issueId}/events/?${params.toString()}`,
  );
}

/**
 * Execute an incident response request within the configured organization.
 * A list with more pages returns `{ data, cursor }`, and an object response
 * (event search) gains a `cursor` field; pass `cursor` back to read the next page.
 */
export async function incidentRequest<T>(
  path: string[],
  query: Record<string, string | number | boolean | string[] | undefined> = {},
  method: "GET" | "PUT" | "POST" = "GET",
  body?: Record<string, unknown>,
): Promise<T | { data: T; cursor: string } | (T & { cursor: string })> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      params.append(key, String(item));
    }
  }
  const segments = path.map(encodeURIComponent);
  // "." and ".." survive encoding and would let URL normalization move the request.
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("Sentry path arguments must name a single path segment");
  }
  const endpoint = "/" + segments.join("/") + "/";
  const response = await sentryResponse(endpoint + (params.size ? `?${params}` : ""), {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data: T = await response.json();
  const cursor = nextPageCursor(response.headers.get("Link"));
  if (!cursor) return data;
  if (Array.isArray(data)) return { data, cursor };
  // Event search returns { data, meta }: keep its fields and add the cursor.
  if (data && typeof data === "object" && !("cursor" in (data as object))) {
    return { ...data, cursor };
  }
  return data;
}

export function defaultOrganization(): string {
  return getRequiredOrg();
}
