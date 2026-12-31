/** Trust tiers of OKF §5.3, from lowest to highest. */
const OKF_TRUST_TIERS = ["unverified", "machine_confirmed", "human_reviewed"] as const;
type OkfTrustTier = (typeof OKF_TRUST_TIERS)[number];

/** Most `sources` entries a response lists; `sources.total` still counts every valid entry. */
const MAX_OKF_RESPONSE_SOURCES = 20;
/** Most `verified` events a response lists, newest first. */
const MAX_OKF_RESPONSE_VERIFIED = 20;

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
/** Warning codes this reader adds to a file's OKF diagnostics. */
export type OkfLifecycleWarning =
  | "unknown_status"
  | "invalid_stale_after"
  | "invalid_timestamp"
  | "ignored_generated"
  | "ignored_verified_event"
  | "ignored_source"
  | "invalid_superseded_by"
  | "superseded_by_without_deprecated";

function validCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/**
 * Parse one OKF timestamp (§5): an RFC 3339 date-time with an offset, or a date only (the start of that day in UTC).
 * @returns The instant as ISO 8601 UTC text, null when absent (null, empty string), or `invalid`.
 */
function parseOkfTimestamp(value: unknown): string | null | "invalid" {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return "invalid";
  const text = value.trim();
  const date = DATE_ONLY.exec(text);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    return validCalendarDay(year, month, day)
      ? `${date[1]}-${date[2]}-${date[3]}T00:00:00.000Z`
      : "invalid";
  }
  const match = DATE_TIME.exec(text);
  if (!match) return "invalid";
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zone = match[8]!;
  if (!validCalendarDay(year, month, day) || hour > 23 || minute > 59 || second > 60) {
    return "invalid";
  }
  if (zone.length > 1 && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) {
    return "invalid";
  }
  // A leap second reads as the next instant; Date does not represent second 60.
  const milliseconds = Date.parse(text.replace(/[t ]/, "T").replace(/:60(?=[.Zz+-])/, ":59")) +
    (second === 60 ? 1000 : 0);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : "invalid";
}

/** OKF §11.2: null, an empty string and an empty list read as absent; one item reads as a list of one. */
function asList(value: unknown): unknown[] {
  if (value === null || value === undefined || value === "") return [];
  return Array.isArray(value) ? value : [value];
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An actor (§7) whose scheme is `human:`; only these give the human-reviewed tier. */
function isHumanActor(actor: string): boolean {
  return actor.startsWith("human:");
}

function readGenerated(value: unknown, warn: (code: OkfLifecycleWarning) => void) {
  if (value === null || value === undefined || value === "") return null;
  const by = isMapping(value) ? nonEmptyString(value.by) : null;
  if (!isMapping(value) || !by) {
    warn("ignored_generated");
    return null;
  }
  const at = parseOkfTimestamp(value.at);
  if (at === "invalid") warn("invalid_timestamp");
  return { by, at: at === "invalid" ? null : at };
}

function readVerified(value: unknown, warn: (code: OkfLifecycleWarning) => void) {
  const events: { by: string; at: string }[] = [];
  for (const entry of asList(value)) {
    const by = isMapping(entry) ? nonEmptyString(entry.by) : null;
    const at = isMapping(entry) ? parseOkfTimestamp(entry.at) : null;
    if (!by || at === null || at === "invalid") {
      warn("ignored_verified_event");
      continue;
    }
    events.push({ by, at });
  }
  return events;
}

function readSources(
  value: unknown,
  resolve: (value: string) => string | null,
  warn: (code: OkfLifecycleWarning) => void,
) {
  const items = [];
  let total = 0;
  for (const entry of asList(value)) {
    const resource = isMapping(entry) ? nonEmptyString(entry.resource) : null;
    if (!isMapping(entry) || !resource) {
      warn("ignored_source");
      continue;
    }
    total++;
    const lastModified = parseOkfTimestamp(entry.last_modified);
    if (lastModified === "invalid") warn("invalid_timestamp");
    if (items.length >= MAX_OKF_RESPONSE_SOURCES) continue;
    const resourcePath = resolve(resource);
    items.push({
      resource,
      resource_path: resourcePath,
      id: nonEmptyString(entry.id),
      title: nonEmptyString(entry.title),
      author: nonEmptyString(entry.author),
      last_modified: lastModified === "invalid" ? null : lastModified,
    });
  }
  return { total, items };
}

function readStatus(value: unknown, warn: (code: OkfLifecycleWarning) => void): string {
  if (value === null || value === undefined || value === "") return "stable";
  const status = typeof value === "string" ? value.trim() : JSON.stringify(value);
  if (!status) return "stable";
  if (status !== "draft" && status !== "stable" && status !== "deprecated") warn("unknown_status");
  return status;
}

/** Read the concept fields and warnings returned by the knowledge catalog (OKF §5). */
export function readOkfLifecycle(
  metadata: Record<string, unknown>,
  resolve: (value: string) => string | null,
  now: number,
) {
  const warnings = new Set<OkfLifecycleWarning>();
  const warn = (code: OkfLifecycleWarning) => warnings.add(code);

  const generated = readGenerated(metadata.generated, warn);
  const events = readVerified(metadata.verified, warn);
  // §5.3: an event is current at or after generated.at, or when the content has no generated time.
  const generatedAt = generated?.at ? Date.parse(generated.at) : null;
  const verified = events
    .map((event) => ({
      ...event,
      current: generatedAt === null || Date.parse(event.at) >= generatedAt,
    }))
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
  const current = verified.filter((event) => event.current);
  const tier: OkfTrustTier = current.length === 0
    ? "unverified"
    : current.some((event) => isHumanActor(event.by))
    ? "human_reviewed"
    : "machine_confirmed";

  const status = readStatus(metadata.status, warn);
  let supersededBy: string | null = null;
  const rawSupersededBy = metadata.superseded_by;
  if (rawSupersededBy !== null && rawSupersededBy !== undefined && rawSupersededBy !== "") {
    supersededBy = nonEmptyString(rawSupersededBy);
    if (!supersededBy) warn("invalid_superseded_by");
    else if (status !== "deprecated") warn("superseded_by_without_deprecated");
  }

  const staleAt = parseOkfTimestamp(metadata.stale_after);
  if (staleAt === "invalid") warn("invalid_stale_after");

  return {
    trust: {
      tier,
      generated,
      verified: verified.slice(0, MAX_OKF_RESPONSE_VERIFIED),
    },
    lifecycle: {
      status,
      current: status === "stable",
      superseded_by: supersededBy,
      superseded_by_path: supersededBy ? resolve(supersededBy) : null,
      stale: staleAt === "invalid" || (staleAt !== null && now >= Date.parse(staleAt)),
      stale_after: staleAt === "invalid" ? null : staleAt,
    },

    sources: readSources(metadata.sources, resolve, warn),
    warnings: [...warnings],
  };
}
