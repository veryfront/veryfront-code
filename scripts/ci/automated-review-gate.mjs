import { createHash } from "node:crypto";

const BOTS = new Map([
  ["chatgpt-codex-connector[bot]", 199175422],
  ["github-actions[bot]", 41898282],
]);
const CODEX_LOGIN = "chatgpt-codex-connector[bot]";
const GITHUB_ACTIONS_LOGIN = "github-actions[bot]";
const CODEX_NO_FINDINGS = "Codex Review: Didn't find any major issues.";
const CODEX_REVIEW_RECEIPT_PREFIX = "<!-- codex-review-receipt:v1 -->\n\n";

// Only one known receipt envelope may surround a clean connector verdict.
function isCodexCleanVerdict(body, allowLegacyWhitespace = false) {
  const normalized = body.replaceAll("\r\n", "\n");
  const markers = normalized.match(/<!--\s*codex-review-receipt\b/g) ?? [];
  if (markers.length === 0) {
    const legacy = allowLegacyWhitespace ? normalized.trim() : normalized;
    return legacy.startsWith(CODEX_NO_FINDINGS);
  }
  if (
    markers.length !== 1 || !normalized.startsWith(CODEX_REVIEW_RECEIPT_PREFIX)
  ) {
    return false;
  }
  return normalized.slice(CODEX_REVIEW_RECEIPT_PREFIX.length).startsWith(
    CODEX_NO_FINDINGS,
  );
}

const CODEX_REVIEW_STATE_METADATA =
  /^<!-- codex-review-state:v1 (\{[^\r\n]{1,4096}\}) -->$/;
const CODEX_REVIEW_SUMMARY_MARKER =
  "<!-- codex-pull-request-review-summary -->";
const CODEX_REVIEW_SUMMARY_ROW =
  /^\| 📝 \*\*Code Review\*\* \| ✅ \*\*Completed\*\* <relative-time datetime="([^"]+)">([^<]+)<\/relative-time> \| `([0-9a-f]{7,40})` \| ([^|\r\n]+) \|$/;
const CODEX_SECURITY_SUMMARY_METADATA =
  /^<!-- codex-security-review:v1 (\{[^\r\n]{1,4096}\}) -->$/;
const CODEX_SECURITY_SUMMARY_ROW = new RegExp(
  CODEX_REVIEW_SUMMARY_ROW.source.replace("📝", "🔒").replace(
    "Code Review",
    "Security Review",
  ),
);
// The bot has used several wordings for an exhausted quota, and it keeps the
// remediation sentence free to change: on 22 Dec 2026 it answered "Codex usage
// limits have been reached for code reviews. Please check with the admins of
// this repo to increase the limits by adding credits." Match the opening claim
// only, so a new remediation sentence cannot turn a quota notice back into a
// silent wait for the review timeout.
const CODEX_USAGE_LIMIT =
  /^(?:You have reached your Codex usage limits|Codex usage limits have been reached)\b/i;
// The review bot bills the code review and the optional security review against
// separate quotas. This gate requires only the code review, and the bot still
// delivers it when the security-review quota alone is exhausted, so a notice
// naming security reviews is not evidence of anything. Every other notice,
// including the generic one, stays a terminal rate-limit failure: fail closed.
const CODEX_SECURITY_REVIEW_USAGE_LIMIT =
  /^(?:You have reached your Codex usage limits|Codex usage limits have been reached) for security reviews?\b/i;
const CODEX_REVIEWED_COMMIT = /\*\*Reviewed commit:\*\* `([0-9a-f]{10})`/i;
const REVIEW_REQUEST_MARKER =
  /^<!-- automated-review-request: ([0-9a-f]{40})(?: ([a-z0-9-]{1,64}))? -->\n@codex review$/i;
const FULL_SHA = /^[0-9a-f]{40}$/i;
const REQUEST_KEY = /^[a-z0-9-]{1,64}$/i;
const MAX_ITEMS_PER_SOURCE = 500;
// Timelines include commits and lifecycle events as well as review evidence.
const MAX_TIMELINE_ITEMS = 5000;
const CODEX_REACTION_RETRY_DELAYS_MS = [1000, 2000, 4000];
const MAX_TIMEOUT_TARGETS_PER_RUN = 25;
const MAX_TIMEOUT_DISCOVERY_PAGES = 20;
const TIMEOUT_DISCOVERY_ROTATION_MS = 10 * 60 * 1000;
const REVIEW_PROPAGATION_RETRY_SUFFIX = "; queue retry pending";
const REVIEW_RETRY_FINALIZED_SUFFIX = "; retry finalized";
const REVIEW_FAILURE_DETAILS = new Map([
  ["rate-limited", "automated review rate limited"],
  ["timed-out", "automated review timed out"],
  ["unavailable", "review status unavailable"],
  ["request-unavailable", "review request unavailable"],
]);
const TRUSTED_PERMISSIONS = new Set(["admin", "maintain", "write"]);
const REVIEW_EPOCH_EVENTS = new Set([
  "base_ref_changed",
  "reopened",
  "ready_for_review",
]);
const REVIEW_REQUEST_EVENT_KINDS = new Map([
  ["reopen", "reopened"],
  ["base", "base_ref_changed"],
  ["ready", "ready_for_review"],
]);
const REVIEW_BOUNDARY_REQUEST_KEYS = new Map([
  ["reopened", "reopen"],
  ["base_ref_changed", "base"],
  ["ready_for_review", "ready"],
]);
/** @type {(ref: string) => Promise<string | undefined>} */
const NO_COMMIT = () => Promise.resolve(undefined);
/** @type {(login: string) => Promise<boolean>} */
const NO_TRUSTED_HUMAN = () => Promise.resolve(false);
const WAIT_FOR_REACTION = (delayMs) =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

export const AUTOMATED_REVIEW_STATUS_CONTEXT = "Automated review";
export const AUTOMATED_REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

const REVIEW_WAKEUP_PATH = ".github/workflows/automated-review-wakeup.yml";

function isPositiveStatusId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Produce a compact, non-ambiguous binding for a pull request base. */
export function reviewBaseBinding(baseRepositoryId, baseRef) {
  if (!Number.isSafeInteger(baseRepositoryId) || baseRepositoryId < 1) {
    throw new Error("Pull request base repository is invalid");
  }
  if (
    typeof baseRef !== "string" || baseRef.length === 0 ||
    baseRef.length > 1024 || baseRef.includes("\0")
  ) {
    throw new Error("Pull request base ref is invalid");
  }
  return createHash("sha256")
    .update(`${baseRepositoryId}\0${baseRef}`)
    .digest("hex");
}

/** The pull request fields a ready, draft, close or reopen changes as soon as it happens. */
function pullRequestLifecycle(pullRequest) {
  return JSON.stringify([pullRequest?.state ?? null, pullRequest?.draft ?? null]);
}

function pullRequestBaseBinding(pullRequest) {
  return reviewBaseBinding(
    pullRequest?.base?.repo?.id,
    pullRequest?.base?.ref,
  );
}

/** Parse immutable PR identity carried by a trusted review wakeup run. */
export function parseReviewWakeupRun(run) {
  const path = typeof run?.path === "string" ? run.path : "";
  const trustedPath = path === REVIEW_WAKEUP_PATH ||
    path.startsWith(`${REVIEW_WAKEUP_PATH}@`);
  const displayTitle = typeof run?.display_title === "string"
    ? run.display_title
    : "";
  const titleMatch = /^automated-review-wakeup-pr-([1-9]\d*)-eligible$/.exec(
    displayTitle,
  );
  const pullNumber = titleMatch ? Number(titleMatch[1]) : undefined;
  const headRepositoryId = run?.head_repository?.id;
  if (
    !trustedPath ||
    run?.event !== "pull_request_review" ||
    !Number.isSafeInteger(run?.id) ||
    run.id < 1 ||
    !Number.isSafeInteger(pullNumber) ||
    !Number.isSafeInteger(headRepositoryId) ||
    headRepositoryId < 1 ||
    typeof run?.head_branch !== "string" ||
    run.head_branch.length === 0 ||
    typeof run?.head_sha !== "string" ||
    !FULL_SHA.test(run.head_sha)
  ) return undefined;
  return {
    pullNumber,
    headBranch: run.head_branch,
    headSha: run.head_sha.toLowerCase(),
    headRepositoryId,
  };
}

/** Bind a parsed wakeup to one current PR before granting write authority. */
export function matchesReviewWakeupPullRequest(
  signal,
  pullRequest,
  repository,
) {
  return pullRequest?.number === signal?.pullNumber &&
    pullRequest?.state === "open" &&
    pullRequest?.head?.ref === signal?.headBranch &&
    typeof pullRequest?.head?.sha === "string" &&
    pullRequest?.head?.repo?.id === signal?.headRepositoryId &&
    typeof pullRequest?.base?.ref === "string" &&
    pullRequest.base.ref.length > 0 &&
    pullRequest.base.ref.length <= 1024 &&
    !pullRequest.base.ref.includes("\0") &&
    pullRequest?.base?.repo?.id === repository?.id;
}

function isPinnedBot(user, login) {
  return user?.login === login &&
    user?.id === BOTS.get(login) &&
    user?.type === "Bot";
}

function isPinnedCodexReaction(user) {
  // GitHub reports this app identity as User on issue reactions and Bot on
  // issue comments. Keep that API-specific variation local to reactions.
  return user?.login === CODEX_LOGIN &&
    user?.id === BOTS.get(CODEX_LOGIN) &&
    (user?.type === "Bot" || user?.type === "User");
}

function parseCompletedSecurityReviewDisplay(lines) {
  const metadataMatch = CODEX_SECURITY_SUMMARY_METADATA.exec(lines[1]);
  if (!metadataMatch) return undefined;
  let metadata;
  try {
    metadata = JSON.parse(metadataMatch[1]);
  } catch {
    return undefined;
  }
  const keys = [
    "blockingSeverityThreshold",
    "headSha",
    "mergeGateEnabled",
    "pullRequestNumber",
    "repository",
    "status",
  ];
  if (
    !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
    Object.keys(metadata).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(metadata, key)) ||
    !["P0", "P1", "P2", "P3"].includes(metadata.blockingSeverityThreshold) ||
    typeof metadata.headSha !== "string" || !FULL_SHA.test(metadata.headSha) ||
    typeof metadata.mergeGateEnabled !== "boolean" ||
    !Number.isSafeInteger(metadata.pullRequestNumber) ||
    metadata.pullRequestNumber < 1 ||
    typeof metadata.repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(metadata.repository) ||
    metadata.status !== "completed"
  ) return undefined;
  lines[1] = "";
  // Accept either display order within the same two-row table. The explicit
  // labels identify each role; extra, missing or duplicate rows still fail closed.
  const summaryRows = lines.slice(8, 10);
  const codeRowLine = summaryRows.find((line) =>
    CODEX_REVIEW_SUMMARY_ROW.test(line)
  );
  const securityRowLine = summaryRows.find((line) =>
    CODEX_SECURITY_SUMMARY_ROW.test(line)
  );
  if (!codeRowLine || !securityRowLine) return undefined;
  const securityRow = CODEX_SECURITY_SUMMARY_ROW.exec(securityRowLine);
  if (
    !securityRow || securityRow[1] !== securityRow[2] ||
    securityRow[4].trim().length === 0 ||
    !metadata.headSha.toLowerCase().startsWith(securityRow[3].toLowerCase())
  ) return undefined;
  lines.splice(8, 2, codeRowLine);
  return { row: securityRow, headSha: metadata.headSha };
}

function parseSummaryCompletionDatetime(value) {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
      .exec(value);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [
    31,
    leap ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function hasInvalidSummaryCompletionTime(
  completedAt,
  updatedAt,
  updatedAtIsWholeSecond,
) {
  return !Number.isFinite(completedAt) ||
    (completedAt > updatedAt &&
      (!updatedAtIsWholeSecond || completedAt >= updatedAt + 1000));
}

// The live v1 connector inserts compact state metadata before its display table.
// Security state never substitutes for a completed, clean code review.
function parseCompletedCodexStateMetadata(line) {
  const match = CODEX_REVIEW_STATE_METADATA.exec(line);
  if (!match) return undefined;
  let metadata;
  try {
    metadata = JSON.parse(match[1]);
  } catch {
    return undefined;
  }
  if (
    !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
    JSON.stringify(metadata) !== match[1] ||
    Object.keys(metadata).length !== 2 ||
    !Object.hasOwn(metadata, "code_review") ||
    !Object.hasOwn(metadata, "security_review")
  ) return undefined;
  const keys = [
    "commit_sha",
    "has_any_findings",
    "has_unresolved_findings",
    "status",
  ];
  for (const state of [metadata.code_review, metadata.security_review]) {
    if (
      !state || typeof state !== "object" || Array.isArray(state) ||
      Object.keys(state).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(state, key)) ||
      (state.commit_sha !== null &&
        (typeof state.commit_sha !== "string" ||
          !FULL_SHA.test(state.commit_sha))) ||
      (state.has_any_findings !== null &&
        typeof state.has_any_findings !== "boolean") ||
      (state.has_unresolved_findings !== null &&
        typeof state.has_unresolved_findings !== "boolean") ||
      (state.status !== null &&
        (typeof state.status !== "string" || state.status.length === 0 ||
          state.status.length > 32))
    ) return undefined;
  }
  const code = metadata.code_review;
  const security = metadata.security_review;
  if (
    typeof code.commit_sha !== "string" || code.status !== "completed" ||
    (security.commit_sha !== null &&
      security.commit_sha.toLowerCase() !== code.commit_sha.toLowerCase())
  ) return undefined;
  const reportsFindings = (state) =>
    state.has_unresolved_findings === true ||
    (state.has_any_findings === true &&
      state.has_unresolved_findings !== false);
  const codeFindings = reportsFindings(code);
  const securityFindings = reportsFindings(security);
  return {
    head: code.commit_sha,
    // Historical findings persist after resolution. They do not revoke a
    // separate clean receipt, but never qualify this summary as clean proof.
    hasFindings: codeFindings || securityFindings,
    codeFindings,
    securityFindings,
    clean: code.has_any_findings === false &&
      code.has_unresolved_findings === false,
  };
}

function parseCompletedCodexSummary(comment) {
  if (
    !isPinnedBot(comment?.user, CODEX_LOGIN) ||
    typeof comment?.body !== "string"
  ) return undefined;
  const lines = comment.body.replaceAll("\r\n", "\n").split("\n");
  let stateMetadata;
  const stateMarkers = comment.body.match(/<!--\s*codex-review-state\b/g) ?? [];
  if (stateMarkers.length > 0) {
    if (stateMarkers.length !== 1) return undefined;
    stateMetadata = parseCompletedCodexStateMetadata(lines[1] ?? "");
    if (!stateMetadata) return undefined;
    lines.splice(1, 1);
  }
  // The connector changed only its display heading to a collapsible block.
  // Normalize that exact wrapper; retain metadata, row, SHA, epoch and reaction
  // authentication below instead of treating presentation text as a verdict.
  if (
    lines[2] === "<details>" &&
    lines[3] ===
      "<summary><strong>Codex Review Summary</strong>: ✅ Completed</summary>"
  ) {
    lines.splice(2, 2, "## Codex Review Summary");
  }
  // The connector now includes its separate security-review display in this
  // comment. It is never code-review proof: retain the exact Code Review row,
  // head resolution, pinned identity, epoch and later reaction requirements.
  let securityDisplay;
  if (lines[1]?.startsWith("<!-- codex-security-review:")) {
    securityDisplay = parseCompletedSecurityReviewDisplay(lines);
    if (!securityDisplay) return undefined;
  }
  const expectedPrefix = [
    CODEX_REVIEW_SUMMARY_MARKER,
    "",
    "## Codex Review Summary",
    "",
    "This comment shows the latest Codex review activity on this pull request.",
    "",
    "| Review | Status | Commit | Review trigger |",
    "| --- | --- | --- | --- |",
  ];
  if (
    expectedPrefix.some((line, index) => lines[index] !== line) ||
    (lines[9] !== undefined && lines[9] !== "") ||
    lines.slice(9).some((line) => /^\|.*\|$/.test(line.trim()))
  ) return undefined;
  const row = CODEX_REVIEW_SUMMARY_ROW.exec(lines[8] ?? "");
  if (!row || row[1] !== row[2] || row[4].trim().length === 0) {
    return undefined;
  }
  const completedAt = parseSummaryCompletionDatetime(row[1]);
  const createdAt = Date.parse(comment?.created_at ?? "");
  const updatedAtText = comment?.updated_at ?? "";
  const updatedAt = Date.parse(updatedAtText);
  const updatedAtIsWholeSecond = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(
    updatedAtText,
  );
  const securityRow = securityDisplay?.row;
  const securityCompletedAt = securityRow
    ? parseSummaryCompletionDatetime(securityRow[1])
    : undefined;
  if (
    securityCompletedAt !== undefined &&
    (securityCompletedAt < createdAt ||
      securityRow[3] !== row[3] ||
      hasInvalidSummaryCompletionTime(
        securityCompletedAt,
        updatedAt,
        updatedAtIsWholeSecond,
      ))
  ) return undefined;
  if (
    !Number.isFinite(createdAt) || !Number.isFinite(updatedAt) ||
    createdAt > updatedAt ||
    hasInvalidSummaryCompletionTime(
      completedAt,
      updatedAt,
      updatedAtIsWholeSecond,
    )
  ) return undefined;
  return {
    shortRef: row[3],
    completedAt,
    updatedAt,
    securityHead: securityDisplay?.headSha,
    stateHead: stateMetadata?.head,
    stateMetadata,
  };
}

async function resolvedCompletedCodexSummary(
  comment,
  headSha,
  boundary,
  resolveCommit,
) {
  const summary = parseCompletedCodexSummary(comment);
  if (
    !summary ||
    (summary.stateHead !== undefined &&
      summary.stateHead.toLowerCase() !== headSha.toLowerCase()) ||
    (summary.securityHead !== undefined &&
      summary.securityHead.toLowerCase() !== headSha.toLowerCase()) ||
    (boundary !== undefined &&
      ((!summary.stateMetadata?.hasFindings &&
        summary.completedAt <= boundary.time) ||
        (summary.stateMetadata?.hasFindings
          ? summary.updatedAt < boundary.time
          : summary.updatedAt <= boundary.time))) ||
    !headSha.toLowerCase().startsWith(summary.shortRef.toLowerCase())
  ) return undefined;
  const resolved = await resolveCommit(summary.shortRef);
  return typeof resolved === "string" && FULL_SHA.test(resolved) &&
      resolved.toLowerCase() === headSha.toLowerCase()
    ? summary
    : undefined;
}

function codexCompletionReaction(reactions, summary, boundary) {
  return reactions.find((candidate) => {
    const createdAt = Date.parse(candidate?.created_at ?? "");
    return isPinnedCodexReaction(candidate?.user) &&
      candidate?.content === "+1" &&
      Number.isFinite(createdAt) && createdAt > summary.updatedAt &&
      (boundary === undefined || createdAt > boundary.time);
  });
}

function isPinnedGraphqlBot(user, login) {
  const graphqlLogin = login.endsWith("[bot]") ? login.slice(0, -5) : login;
  return user?.login === graphqlLogin &&
    user?.databaseId === BOTS.get(login) &&
    user?.__typename === "Bot";
}

// The review bot keeps `has_unresolved_findings` set on its summary after every
// thread it started is resolved. Those code-review findings are historical only
// when a complete thread list has every thread resolved, whoever started it,
// and the pinned bot started at least one of them. Missing, malformed or
// ambiguous thread data keeps the summary blocking.
function allReviewThreadsResolved(reviewThreads) {
  if (!Array.isArray(reviewThreads)) return false;
  const graphqlLogin = CODEX_LOGIN.slice(0, -"[bot]".length);
  let botThreads = 0;
  for (const thread of reviewThreads) {
    if (
      !thread || typeof thread !== "object" || thread.isResolved !== true ||
      (thread.author !== null && typeof thread.author !== "object")
    ) return false;
    const login = thread.author?.login;
    if (login === graphqlLogin || login === CODEX_LOGIN) {
      if (!isPinnedGraphqlBot(thread.author, CODEX_LOGIN)) return false;
      botThreads += 1;
    }
  }
  return botThreads > 0;
}

function isLaterReview(candidate, current, candidateIndex, currentIndex) {
  const candidateTime = Date.parse(candidate?.submitted_at ?? "");
  const currentTime = Date.parse(current?.submitted_at ?? "");
  if (Number.isFinite(candidateTime) && Number.isFinite(currentTime)) {
    if (candidateTime !== currentTime) return candidateTime > currentTime;
  } else if (Number.isFinite(candidateTime) !== Number.isFinite(currentTime)) {
    return Number.isFinite(candidateTime);
  }
  if (
    Number.isSafeInteger(candidate?.id) && Number.isSafeInteger(current?.id) &&
    candidate.id !== current.id
  ) return candidate.id > current.id;
  return candidateIndex > currentIndex;
}

function reviewRequestCandidate(comment, headSha, index) {
  if (
    !isPinnedBot(comment?.user, GITHUB_ACTIONS_LOGIN) ||
    typeof comment?.body !== "string"
  ) return undefined;
  const marker = REVIEW_REQUEST_MARKER.exec(comment.body);
  if (marker?.[1]?.toLowerCase() !== headSha.toLowerCase()) return undefined;
  // A normal synchronize request is only an idempotency marker. The head SHA
  // already excludes proof for earlier commits, so treating the marker as a
  // freshness boundary can erase a valid exact-head review that lands while
  // the publisher is still running. Only keyed base-edit markers establish a
  // same-head reset boundary.
  if (marker[2] === undefined) return undefined;
  const createdAt = Date.parse(comment?.created_at ?? "");
  if (!Number.isFinite(createdAt)) {
    return { time: Number.POSITIVE_INFINITY, id: undefined, index };
  }
  const id = Number.isSafeInteger(comment?.id) && comment.id > 0
    ? comment.id
    : undefined;
  return { time: createdAt, id, index };
}

function isLaterReviewRequest(candidate, current) {
  if (current === undefined || candidate.time > current.time) return true;
  if (candidate.time < current.time) return false;
  if (candidate.id !== undefined && current.id !== undefined) {
    return candidate.id > current.id;
  }
  return candidate.index > current.index;
}

function latestReviewRequest(comments, headSha) {
  let latest;
  for (const [index, comment] of comments.entries()) {
    const candidate = reviewRequestCandidate(comment, headSha, index);
    if (candidate && isLaterReviewRequest(candidate, latest)) {
      latest = candidate;
    }
  }
  return latest;
}

function hasReviewRequest(comments, headSha, requestKey) {
  return comments.some((comment) => {
    if (
      !isPinnedBot(comment?.user, GITHUB_ACTIONS_LOGIN) ||
      typeof comment?.body !== "string"
    ) return false;
    const marker = REVIEW_REQUEST_MARKER.exec(comment.body);
    return marker?.[1]?.toLowerCase() === headSha.toLowerCase() &&
      marker?.[2] === requestKey;
  });
}

function parseReviewEpochNotBefore(value) {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new TypeError("Review epoch timestamp is malformed");
  }
  return parsed;
}

function reviewEpochEventIdentity(epoch) {
  return Number.isSafeInteger(epoch?.id) && epoch.id > 0
    ? `-e-${epoch.id.toString(36)}`
    : "";
}

function parseBase36Identity(value) {
  if (typeof value !== "string" || !/^[0-9a-z]+$/i.test(value)) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 36);
  return Number.isSafeInteger(parsed) && parsed > 0 &&
      parsed.toString(36) === value.toLowerCase()
    ? parsed
    : undefined;
}

function parseCompactRunBoundReviewRequestKey(requestKey) {
  if (typeof requestKey !== "string") return undefined;
  const match =
    /^(base|ready|reopen)-r-([0-9a-z]+)-t-([0-9a-z]+)(?:-e-([0-9a-z]+))?$/i
      .exec(requestKey);
  if (!match) return undefined;
  const epochTime = parseBase36Identity(match[3]);
  const eventId = match[4] === undefined
    ? undefined
    : parseBase36Identity(match[4]);
  if (epochTime === undefined || (match[4] !== undefined && !eventId)) {
    return undefined;
  }
  return {
    requestKind: match[1].toLowerCase(),
    eventKind: REVIEW_REQUEST_EVENT_KINDS.get(match[1].toLowerCase()),
    epochTime,
    eventId,
  };
}

function parseLegacyRunBoundReviewRequestKey(requestKey) {
  if (typeof requestKey !== "string") return undefined;
  const match =
    /^(base|ready|reopen)-run-([1-9]\d*)-at-(\d{13})(?:-event-([1-9]\d*))?$/
      .exec(requestKey);
  if (!match) return undefined;
  const epochTime = Number(match[3]);
  const eventId = match[4] === undefined ? undefined : Number(match[4]);
  if (
    !Number.isSafeInteger(epochTime) || epochTime < 1 ||
    (match[4] !== undefined && !isPositiveStatusId(eventId))
  ) return undefined;
  return {
    requestKind: match[1],
    eventKind: REVIEW_REQUEST_EVENT_KINDS.get(match[1]),
    epochTime,
    eventId,
  };
}

function parseRunBoundReviewRequestKey(requestKey) {
  return parseCompactRunBoundReviewRequestKey(requestKey) ??
    parseLegacyRunBoundReviewRequestKey(requestKey);
}

function durableReviewRequestKey(
  events,
  requestKey,
  reviewEpochNotBefore,
  reviewEpochRunKey,
) {
  const eventKind = REVIEW_REQUEST_EVENT_KINDS.get(requestKey);
  if (eventKind === undefined) return requestKey;
  const notBefore = parseReviewEpochNotBefore(reviewEpochNotBefore);
  const latestEpoch = latestReviewEpochChange(events);
  if (latestEpoch === undefined) {
    throw new Error("Could not resolve the current review epoch event");
  }
  if (notBefore !== undefined && latestEpoch.time < notBefore) {
    throw new Error("The current review epoch event is not visible");
  }
  if (latestEpoch.kind !== eventKind) {
    if (notBefore !== undefined && latestEpoch.time === notBefore) {
      throw new Error("The current review epoch event is not visible");
    }
    return undefined;
  }
  if (notBefore !== undefined && latestEpoch.time === notBefore) {
    if (
      typeof reviewEpochRunKey !== "string" ||
      !/^[1-9]\d*$/.test(reviewEpochRunKey)
    ) throw new Error("Review epoch run key is malformed");
    const eventIdentity = reviewEpochEventIdentity(latestEpoch);
    const compactRunKey = Number.isSafeInteger(latestEpoch.id) &&
        latestEpoch.id > 0
      ? latestEpoch.id.toString(36)
      : BigInt(reviewEpochRunKey).toString(36);
    return `${requestKey}-r-${compactRunKey}-t-${
      notBefore.toString(36)
    }${eventIdentity}`;
  }
  if (!Number.isSafeInteger(latestEpoch.id) || latestEpoch.id < 1) {
    throw new Error("Review epoch event identity is malformed");
  }
  return `${requestKey}-${latestEpoch.id}`;
}

function timelinePosition(timeline, event, id) {
  if (!Number.isSafeInteger(id) || id < 1) return undefined;
  let position;
  for (const [index, item] of timeline.entries()) {
    if (item?.event !== event || item?.id !== id) continue;
    if (position !== undefined) return undefined;
    position = index;
  }
  return position;
}

function latestReviewEpochChange(events) {
  let latest;
  for (const item of events) {
    if (!REVIEW_EPOCH_EVENTS.has(item?.event)) continue;
    const kind = item.event;
    const time = Date.parse(item?.created_at ?? "");
    if (!Number.isFinite(time)) {
      return { time: Number.POSITIVE_INFINITY, kind };
    }
    const id = Number.isSafeInteger(item?.id) && item.id > 0
      ? item.id
      : undefined;
    const laterAtSameTime = time === latest?.time && id !== undefined &&
      (!Number.isSafeInteger(latest?.id) || id > latest.id);
    if (latest === undefined || time > latest.time || laterAtSameTime) {
      latest = id === undefined
        ? { time, kind }
        : { time, kind, id, timelineEvent: kind };
    }
  }
  return latest;
}

function sameReviewEpoch(left, right) {
  if (left === undefined || right === undefined) return left === right;
  return left.time === right.time && left.kind === right.kind &&
    left.id === right.id;
}

function activeReviewBoundary(
  request,
  reviewNotBefore,
  epochChange,
  preferReviewNotBefore = false,
) {
  // The issue event is GitHub's durable record of the review-epoch change. The
  // workflow writes its reset status later, so letting that timestamp replace
  // the event would reject valid evidence submitted between the two writes.
  const boundary = reviewNotBefore === undefined
    ? undefined
    : { time: reviewNotBefore, kind: "status" };
  // A run-bound reset exists only when the triggering event cannot be ordered
  // safely. Keep its published status as the boundary until a later lifecycle
  // event supersedes the run-bound status.
  if (preferReviewNotBefore && boundary !== undefined) return boundary;
  if (epochChange !== undefined) return epochChange;
  if (
    boundary?.kind === "status" &&
    request?.time === boundary.time
  ) return { ...request, timelineEvent: "commented" };
  if (boundary !== undefined || request === undefined) return boundary;
  return { ...request, timelineEvent: "commented" };
}

function reviewRequestKeyFromBoundary(boundary) {
  const requestKey = REVIEW_BOUNDARY_REQUEST_KEYS.get(boundary?.kind);
  return requestKey !== undefined && Number.isSafeInteger(boundary?.id) &&
      boundary.id > 0
    ? `${requestKey}-${boundary.id}`
    : undefined;
}

function evidenceFreshness(
  evidence,
  timelineEvent,
  boundary,
  timeline,
  timeMode = "created",
) {
  if (boundary === undefined) return "newer";
  const time = evidenceTime(evidence, timelineEvent, timeMode);
  if (!Number.isFinite(time)) return "ambiguous";
  if (time < boundary.time) return "older";
  if (time > boundary.time) return "newer";
  if (boundary.timelineEvent === undefined) return "ambiguous";
  const boundaryPosition = timelinePosition(
    timeline,
    boundary.timelineEvent,
    boundary.id,
  );
  const evidencePosition = timelinePosition(
    timeline,
    timelineEvent,
    evidence?.id,
  );
  if (boundaryPosition === undefined || evidencePosition === undefined) {
    return "ambiguous";
  }
  return evidencePosition > boundaryPosition ? "newer" : "older";
}

function evidenceTime(evidence, timelineEvent, timeMode = "created") {
  if (timelineEvent === "reviewed") {
    return Date.parse(evidence?.submitted_at ?? "");
  }
  const createdAt = Date.parse(evidence?.created_at ?? "");
  if (timeMode !== "finding") return createdAt;
  const updatedAt = Date.parse(evidence?.updated_at ?? "");
  if (Number.isFinite(createdAt) && Number.isFinite(updatedAt)) {
    return Math.max(createdAt, updatedAt);
  }
  return Number.isFinite(updatedAt) ? updatedAt : createdAt;
}

function isProvablyUneditedComment(comment) {
  const createdAt = Date.parse(comment?.created_at ?? "");
  const updatedAt = Date.parse(comment?.updated_at ?? "");
  return Number.isFinite(createdAt) && Number.isFinite(updatedAt) &&
    updatedAt === createdAt;
}

function isEditedComment(comment) {
  const createdAt = Date.parse(comment?.created_at ?? "");
  const updatedAt = Date.parse(comment?.updated_at ?? "");
  return Number.isFinite(createdAt) && Number.isFinite(updatedAt) &&
    updatedAt !== createdAt;
}

function isEvidenceProvablyLater(candidate, current, timeline) {
  const candidateTime = candidate.time ?? evidenceTime(
    candidate.evidence,
    candidate.timelineEvent,
  );
  const currentTime = current.time ??
    evidenceTime(current.evidence, current.timelineEvent);
  if (!Number.isFinite(candidateTime) || !Number.isFinite(currentTime)) {
    return false;
  }
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  // The timeline records a comment's creation position, not its later edit.
  // It therefore cannot order a same-second success against an edited finding.
  if (
    current.timelineEvent === "commented" &&
    isEditedComment(current.evidence)
  ) return false;
  const candidatePosition = timelinePosition(
    timeline,
    candidate.timelineEvent,
    candidate.evidence?.id,
  );
  const currentPosition = timelinePosition(
    timeline,
    current.timelineEvent,
    current.evidence?.id,
  );
  return candidatePosition !== undefined && currentPosition !== undefined &&
    candidatePosition > currentPosition;
}

function reviewResetDescription(pullNumber, baseBinding, requestKey) {
  const prefix = `PR#${pullNumber} reset base:${baseBinding}`;
  if (requestKey === undefined) return prefix;
  const encodedKey = parseRunBoundReviewRequestKey(requestKey) !== undefined
    ? requestKey
    : createHash("sha256").update(requestKey).digest("hex").slice(0, 12);
  return `${prefix} key:${encodedKey}`;
}

function hasReviewReset(statuses, pullNumber, baseBinding, requestKey) {
  const description = reviewResetDescription(
    pullNumber,
    baseBinding,
    requestKey,
  );
  return statuses.some((status) =>
    status?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
    status?.state === "pending" &&
    status?.description === description &&
    isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
  );
}

function latestReviewResetTime(statuses, pullNumber, baseBinding) {
  let latest;
  const descriptionPrefix = reviewResetDescription(pullNumber, baseBinding);
  for (const status of statuses) {
    if (
      status?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
      status?.state !== "pending" ||
      typeof status?.description !== "string" ||
      (status.description !== descriptionPrefix &&
        !status.description.startsWith(`${descriptionPrefix} key:`)) ||
      !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
    ) continue;
    const createdAt = Date.parse(status?.created_at ?? "");
    if (!Number.isFinite(createdAt)) return Number.POSITIVE_INFINITY;
    if (latest === undefined || createdAt > latest) latest = createdAt;
  }
  return latest;
}

function latestRunBoundReviewRequestKey(
  statuses,
  pullNumber,
  baseBinding,
  boundary,
) {
  const prefix = `${reviewResetDescription(pullNumber, baseBinding)} key:`;
  let latest;
  for (const status of statuses) {
    if (
      status?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
      status?.state !== "pending" ||
      typeof status?.description !== "string" ||
      !status.description.startsWith(prefix) ||
      !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
    ) continue;
    const requestKey = status.description.slice(prefix.length);
    const runBound = parseRunBoundReviewRequestKey(requestKey);
    if (!runBound) continue;
    const createdAt = Date.parse(status?.created_at ?? "");
    if (!Number.isFinite(createdAt)) continue;
    if (boundary !== undefined && createdAt < boundary.time) continue;
    if (latest === undefined || createdAt > latest.createdAt) {
      latest = {
        requestKey,
        createdAt,
        epochTime: runBound.epochTime,
        eventId: runBound.eventId,
        eventKind: runBound.eventKind,
      };
    }
  }
  return latest;
}

function runBoundRequestBelongsToBoundary(request, boundary) {
  if (request === undefined) return false;
  if (boundary === undefined || !REVIEW_EPOCH_EVENTS.has(boundary.kind)) {
    return true;
  }
  if (boundary.time !== request.epochTime) {
    return boundary.time < request.epochTime;
  }
  return boundary.kind === request.eventKind &&
    boundary.id === request.eventId;
}

function latestPendingReviewStatus(statuses, pullNumber) {
  const status = latestReviewGateStatusForPull(statuses, pullNumber);
  if (
    status?.state === "pending" &&
    isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
  ) return status;
  if (!isTrustedOperationalReviewFailure(status, pullNumber)) return undefined;
  const descriptionPrefix = `PR#${pullNumber} `;
  return statuses.find((candidate) =>
    candidate?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
    candidate?.state === "pending" &&
    typeof candidate?.description === "string" &&
    candidate.description.startsWith(descriptionPrefix) &&
    isPinnedBot(candidate?.creator, GITHUB_ACTIONS_LOGIN)
  );
}

function pendingReviewAge(status, now) {
  const createdAt = Date.parse(status?.created_at ?? "");
  return Number.isFinite(createdAt)
    ? now - createdAt
    : Number.POSITIVE_INFINITY;
}

function pendingStatusBelongsToReviewEpoch(
  status,
  boundary,
  pullNumber,
  baseBinding,
) {
  if (status === undefined) return false;
  if (boundary === undefined) return true;
  const createdAt = Date.parse(status.created_at ?? "");
  if (!Number.isFinite(createdAt)) return false;
  if (createdAt !== boundary.time) return createdAt > boundary.time;
  const resetPrefix = reviewResetDescription(pullNumber, baseBinding);
  const description = typeof status.description === "string"
    ? status.description
    : "";
  return description === resetPrefix ||
    description.startsWith(`${resetPrefix} key:`) ||
    (boundary.kind === "ready_for_review" &&
      description.startsWith(`PR#${pullNumber} waits for review `));
}

function pendingHistoryHasBoundaryProof(
  statuses,
  pullNumber,
  boundary,
  failureStatus,
) {
  const descriptionPrefix = `PR#${pullNumber} `;
  const failureAt = Date.parse(failureStatus?.created_at ?? "");
  if (!Number.isFinite(failureAt)) return false;
  return statuses.some((status) => {
    if (
      status?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
      status?.state !== "pending" ||
      typeof status?.description !== "string" ||
      !status.description.startsWith(descriptionPrefix) ||
      !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
    ) return false;
    const createdAt = Date.parse(status?.created_at ?? "");
    if (
      !Number.isFinite(createdAt) || createdAt < boundary.time ||
      createdAt >= failureAt
    ) return false;
    if (createdAt > boundary.time) return true;
    return status.description.startsWith(`PR#${pullNumber} reset base:`) ||
      (boundary.kind === "ready_for_review" &&
        status.description.startsWith(`PR#${pullNumber} waits for review `));
  });
}

function isCodeReviewQuotaNotice(body) {
  return typeof body === "string" && CODEX_USAGE_LIMIT.test(body.trim()) &&
    !CODEX_SECURITY_REVIEW_USAGE_LIMIT.test(body.trim());
}

function latestCodexUsageLimit(
  comments,
  boundary,
  reviewFailureCommentId,
  timeline,
  headSha,
) {
  let latest;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const isTrigger = reviewFailureCommentId !== undefined &&
      comment?.id === reviewFailureCommentId;
    if (
      !isPinnedBot(comment?.user, CODEX_LOGIN) ||
      !isCodeReviewQuotaNotice(comment.body) ||
      (!isTrigger && !isProvablyUneditedComment(comment))
    ) continue;
    if (!commentFollowsHeadCommit(timeline, comment.id, headSha)) continue;
    if (
      evidenceFreshness(comment, "commented", boundary, timeline) !== "newer"
    ) continue;
    if (isTrigger) return comment;
    const createdAt = Date.parse(comment.created_at ?? "");
    if (!Number.isFinite(createdAt)) continue;
    if (createdAt >= latestAt) {
      latest = comment;
      latestAt = createdAt;
    }
  }
  return latest;
}

function forcePushedHeadSha(event) {
  const afterCommit = event?.after_commit;
  if (typeof afterCommit === "string") return afterCommit;
  if (typeof afterCommit?.sha === "string") return afterCommit.sha;
  if (typeof afterCommit?.oid === "string") return afterCommit.oid;
  return typeof event?.commit_id === "string" ? event.commit_id : undefined;
}

function commentFollowsHeadCommit(timeline, commentId, headSha) {
  const commentIndex = timeline.findIndex((item) =>
    item?.event === "commented" && item?.id === commentId
  );
  if (commentIndex < 0) return false;
  let headIndex = -1;
  for (const [index, item] of timeline.entries()) {
    if (
      (item?.event === "committed" && item?.sha === headSha) ||
      (item?.event === "head_ref_force_pushed" &&
        forcePushedHeadSha(item) === headSha)
    ) headIndex = index;
  }
  return headIndex >= 0 && commentIndex > headIndex;
}

/** @param {number} pullNumber */
function draftReviewStatusDescription(pullNumber) {
  return `PR#${pullNumber} draft waits for review`;
}

function reviewFailureDescription(pullNumber, kind, retryPending = false) {
  const detail = REVIEW_FAILURE_DETAILS.get(kind) ??
    "review status unavailable";
  return `PR#${pullNumber} ${detail}${
    retryPending ? REVIEW_PROPAGATION_RETRY_SUFFIX : ""
  }`;
}

function reviewEpochIdentity(requestKey) {
  const runBound = parseRunBoundReviewRequestKey(requestKey);
  return runBound?.eventId === undefined
    ? requestKey ?? "head"
    : `${runBound.requestKind}-${runBound.eventId}`;
}

function reviewEpochToken(requestKey) {
  return createHash("sha256")
    .update(reviewEpochIdentity(requestKey))
    .digest("hex")
    .slice(0, 12);
}

function reviewPropagationRetryDescription(
  pullNumber,
  kind,
  requestKey,
) {
  const epoch = kind === "unavailable" || kind === "request-unavailable"
    ? `; epoch:${reviewEpochToken(requestKey)}`
    : "";
  return `${
    reviewFailureDescription(pullNumber, kind)
  }${epoch}${REVIEW_PROPAGATION_RETRY_SUFFIX}`;
}

function reviewPropagationRetryEpoch(description, pullNumber) {
  if (
    typeof description !== "string" ||
    !description.endsWith(REVIEW_PROPAGATION_RETRY_SUFFIX)
  ) return undefined;
  for (const kind of ["unavailable", "request-unavailable"]) {
    const prefix = `${reviewFailureDescription(pullNumber, kind)}; epoch:`;
    if (!description.startsWith(prefix)) continue;
    const token = description.slice(
      prefix.length,
      -REVIEW_PROPAGATION_RETRY_SUFFIX.length,
    );
    if (/^[0-9a-f]{12}$/.test(token)) return { kind, token };
  }
  return undefined;
}

function reviewFailureKindFromDescription(
  description,
  pullNumber,
  retryPending = false,
) {
  for (const kind of REVIEW_FAILURE_DETAILS.keys()) {
    if (
      description === reviewFailureDescription(pullNumber, kind, retryPending)
    ) return kind;
  }
  const retryEpoch = reviewPropagationRetryEpoch(description, pullNumber);
  if (retryPending && retryEpoch !== undefined) return retryEpoch.kind;
  return undefined;
}

function isTrustedOperationalReviewFailure(status, pullNumber) {
  return status?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
    status?.state === "failure" &&
    status?.description ===
      reviewFailureDescription(pullNumber, "unavailable") &&
    isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN);
}

function terminalStatusHasBoundaryProof(
  status,
  comments,
  boundary,
  timeline,
  headSha,
) {
  if (typeof status?.target_url !== "string") return false;
  const comment = comments.find((candidate) =>
    candidate?.html_url === status.target_url
  );
  return comment !== undefined &&
    latestCodexUsageLimit(
        [comment],
        boundary,
        comment.id,
        timeline,
        headSha,
      ) === comment;
}

function latestTerminalReviewStatus(
  statuses,
  pullNumber,
  boundary,
  comments,
  timeline,
  headSha,
) {
  const rateLimited = reviewFailureDescription(pullNumber, "rate-limited");
  const timedOut = reviewFailureDescription(pullNumber, "timed-out");
  for (const status of statuses) {
    if (
      status?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
      status?.state !== "failure" ||
      !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN) ||
      (status?.description !== rateLimited &&
        status?.description !== timedOut)
    ) continue;
    if (boundary !== undefined) {
      if (status.description === rateLimited) {
        if (
          !terminalStatusHasBoundaryProof(
            status,
            comments,
            boundary,
            timeline,
            headSha,
          )
        ) continue;
      } else if (
        !pendingHistoryHasBoundaryProof(
          statuses,
          pullNumber,
          boundary,
          status,
        )
      ) continue;
    }
    return status;
  }
  return undefined;
}

function canReusePendingStatus(
  status,
  pullNumber,
  isDraft,
  resetPending,
) {
  if (!status || !isPositiveStatusId(status.id) || resetPending) return false;
  const description = typeof status.description === "string"
    ? status.description
    : "";
  if (isDraft) return description === draftReviewStatusDescription(pullNumber);
  return description.startsWith(`PR#${pullNumber} waits for review `) ||
    description.startsWith(`PR#${pullNumber} reset base:`);
}

/** Find one authenticated automated-review proof for the captured head. */
export async function findAutomatedReview(
  {
    reviews,
    comments,
    reactions = /** @type {unknown[]} */ ([]),
    events = /** @type {unknown[]} */ ([]),
    timeline = /** @type {unknown[]} */ ([]),
    reviewThreads = /** @type {unknown[] | undefined} */ (undefined),
  },
  headSha,
  resolveCommit = NO_COMMIT,
  isTrustedHuman = NO_TRUSTED_HUMAN,
  reviewNotBefore = /** @type {number | undefined} */ (undefined),
  preferReviewNotBefore = false,
) {
  if (!FULL_SHA.test(headSha)) return undefined;
  const request = latestReviewRequest(comments, headSha);
  const validReviewNotBefore = reviewNotBefore === undefined ||
      Number.isFinite(reviewNotBefore)
    ? reviewNotBefore
    : Number.POSITIVE_INFINITY;
  const boundary = activeReviewBoundary(
    request,
    validReviewNotBefore,
    latestReviewEpochChange(events),
    preferReviewNotBefore,
  );
  const codexSuccesses = [];
  const codexFindings = [];
  {
    const latestHumanReviews = new Map();
    for (const [index, review] of reviews.entries()) {
      const state = typeof review?.state === "string"
        ? review.state.toUpperCase()
        : "";
      const exactHead = review?.commit_id?.toLowerCase() ===
        headSha.toLowerCase();
      if (!exactHead) continue;
      const freshness = evidenceFreshness(
        review,
        "reviewed",
        boundary,
        timeline,
      );
      if (
        freshness === "newer" && state === "APPROVED" &&
        isPinnedBot(review?.user, CODEX_LOGIN)
      ) {
        codexSuccesses.push({
          evidence: review,
          timelineEvent: "reviewed",
          proof: {
            reviewer: CODEX_LOGIN,
            source: "pull-request-review",
            state,
            url: typeof review.html_url === "string"
              ? review.html_url
              : undefined,
          },
        });
        continue;
      }
      if (
        freshness !== "older" && isPinnedBot(review?.user, CODEX_LOGIN) &&
        (state === "COMMENTED" || state === "CHANGES_REQUESTED")
      ) {
        codexFindings.push({
          evidence: review,
          freshness,
          timelineEvent: "reviewed",
        });
        continue;
      }
      if (
        freshness === "newer" && review?.user?.type === "User" &&
        typeof review?.user?.login === "string"
      ) {
        const current = latestHumanReviews.get(review.user.login);
        if (
          !current ||
          isLaterReview(review, current.review, index, current.index)
        ) latestHumanReviews.set(review.user.login, { review, index });
      }
    }
    for (const [login, latest] of latestHumanReviews) {
      const state = typeof latest.review?.state === "string"
        ? latest.review.state.toUpperCase()
        : "";
      if (state === "APPROVED" && await isTrustedHuman(login)) {
        return {
          reviewer: login,
          source: "human-approval",
          state,
          url: typeof latest.review.html_url === "string"
            ? latest.review.html_url
            : undefined,
        };
      }
    }
  }

  for (const comment of comments) {
    const summary = await resolvedCompletedCodexSummary(
      comment,
      headSha,
      boundary,
      resolveCommit,
    );
    if (!summary) continue;
    if (
      summary.stateMetadata?.codeFindings &&
      !summary.stateMetadata.securityFindings &&
      allReviewThreadsResolved(reviewThreads)
    ) {
      // Resolved code-review history: neither a finding nor clean proof, the
      // same as a summary that reports `has_unresolved_findings: false`.
      continue;
    }
    if (summary.stateMetadata?.hasFindings) {
      const freshness = boundary && summary.updatedAt === boundary.time
        ? "ambiguous"
        : evidenceFreshness(
          comment, "commented", boundary, timeline, "finding",
        );
      if (freshness !== "older") {
        codexFindings.push({
          evidence: comment,
          freshness,
          time: summary.updatedAt,
          timelineEvent: "commented",
        });
      }
      continue;
    }
    if (summary.stateMetadata && !summary.stateMetadata.clean) continue;
    const reaction = codexCompletionReaction(reactions, summary, boundary);
    if (!reaction) continue;
    codexSuccesses.push({
      evidence: reaction,
      time: evidenceTime(reaction, "reacted", "created"),
      timelineEvent: "reacted",
      proof: {
        reviewer: CODEX_LOGIN,
        source: "codex-summary",
        state: "COMMENTED",
        url: typeof comment.html_url === "string"
          ? comment.html_url
          : undefined,
      },
    });
  }

  for (const comment of comments) {
    if (
      !isPinnedBot(comment?.user, CODEX_LOGIN) ||
      typeof comment?.body !== "string"
    ) continue;
    const reviewedCommits = [...comment.body.matchAll(
      new RegExp(CODEX_REVIEWED_COMMIT, "gi"),
    )];
    const shortRef = reviewedCommits.length === 1
      ? reviewedCommits[0][1]
      : undefined;
    if (
      !shortRef ||
      !headSha.toLowerCase().startsWith(shortRef.toLowerCase())
    ) continue;
    const resolved = await resolveCommit(shortRef);
    if (
      typeof resolved === "string" && FULL_SHA.test(resolved) &&
      resolved.toLowerCase() === headSha.toLowerCase()
    ) {
      const cleanVerdict = isCodexCleanVerdict(comment.body);
      const freshness = evidenceFreshness(
        comment,
        "commented",
        boundary,
        timeline,
        cleanVerdict ? "created" : "finding",
      );
      if (freshness === "older") continue;
      if (
        freshness === "newer" && cleanVerdict &&
        isProvablyUneditedComment(comment)
      ) {
        codexSuccesses.push({
          evidence: comment,
          time: evidenceTime(comment, "commented", "created"),
          timelineEvent: "commented",
          proof: {
            reviewer: CODEX_LOGIN,
            source: "codex-comment",
            state: "COMMENTED",
            url: typeof comment.html_url === "string"
              ? comment.html_url
              : undefined,
          },
        });
      } else if (!cleanVerdict) {
        codexFindings.push({
          evidence: comment,
          freshness,
          time: evidenceTime(comment, "commented", "finding"),
          timelineEvent: "commented",
        });
      }
    }
  }
  if (codexFindings.length === 0) return codexSuccesses[0]?.proof;
  return codexSuccesses.find((success) =>
    codexFindings.every((finding) =>
      finding.freshness === "newer" &&
      isEvidenceProvablyLater(success, finding, timeline)
    )
  )?.proof;
}

async function collectAll(
  github,
  endpoint,
  parameters,
  source,
  maxItems = MAX_ITEMS_PER_SOURCE,
) {
  const items = [];
  for await (
    const response of github.paginate.iterator(endpoint, {
      ...parameters,
      per_page: 100,
    })
  ) {
    if (!Array.isArray(response?.data)) {
      throw new Error(`${source} pagination returned malformed data`);
    }
    items.push(...response.data);
    if (items.length > maxItems) {
      throw new Error(`${source} exceeded ${maxItems} items`);
    }
  }
  return items;
}

const PULL_REQUEST_REVIEW_THREADS_QUERY = `
  query PullRequestReviewThreads(
    $owner: String!
    $repo: String!
    $number: Int!
    $cursor: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        number
        reviewThreads(first: 100, after: $cursor) {
          totalCount
          nodes {
            id
            isResolved
            comments(first: 1) {
              nodes {
                author {
                  __typename
                  login
                  ... on Bot {
                    databaseId
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;
const MAX_REVIEW_THREAD_PAGES = MAX_ITEMS_PER_SOURCE / 100;
const MAX_REVIEW_SUMMARY_REREADS = 5;

// Read every review thread with its resolution and root-comment author. Any
// truncated, inconsistent or malformed page fails the whole evidence read.
async function collectReviewThreads(github, common, pullNumber, source) {
  const threads = [];
  let cursor;
  let totalCount;
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
    const response = await github.graphql(PULL_REQUEST_REVIEW_THREADS_QUERY, {
      ...common,
      number: pullNumber,
      cursor,
    });
    const pull = response?.repository?.pullRequest;
    const connection = pull?.reviewThreads;
    const pageInfo = connection?.pageInfo;
    if (
      pull?.number !== pullNumber ||
      !Array.isArray(connection?.nodes) ||
      !Number.isSafeInteger(connection?.totalCount) ||
      connection.totalCount < 0 ||
      (totalCount !== undefined && connection.totalCount !== totalCount) ||
      typeof pageInfo?.hasNextPage !== "boolean" ||
      (pageInfo.hasNextPage &&
        (typeof pageInfo.endCursor !== "string" ||
          pageInfo.endCursor.length === 0 ||
          pageInfo.endCursor === cursor))
    ) {
      throw new Error(`${source} pagination returned malformed data`);
    }
    totalCount = connection.totalCount;
    for (const node of connection.nodes) {
      const roots = node?.comments?.nodes;
      const author = Array.isArray(roots) ? roots[0]?.author : undefined;
      if (
        typeof node?.id !== "string" || node.id.length === 0 ||
        node.id.length > 256 ||
        typeof node?.isResolved !== "boolean" || !Array.isArray(roots) ||
        roots.length > 1 ||
        (roots.length === 1 &&
          (!roots[0] || typeof roots[0] !== "object" ||
            (author !== null && typeof author !== "object")))
      ) {
        throw new Error(`${source} pagination returned malformed data`);
      }
      threads.push({
        id: node.id,
        isResolved: node.isResolved,
        author: author ?? null,
      });
    }
    if (threads.length > MAX_ITEMS_PER_SOURCE) {
      throw new Error(`${source} exceeded ${MAX_ITEMS_PER_SOURCE} items`);
    }
    if (!pageInfo.hasNextPage) {
      if (threads.length !== totalCount) {
        throw new Error(`${source} pagination returned incomplete data`);
      }
      return threads;
    }
    cursor = pageInfo.endCursor;
  }
  throw new Error(`${source} exceeded ${MAX_ITEMS_PER_SOURCE} items`);
}

async function collectAutomatedReviewEvidence(
  github,
  common,
  pullNumber,
  headSha,
  sourcePrefix = "",
) {
  const source = (name) => `${sourcePrefix}${name}`;
  const [reviews, comments, reactions, events, statuses, timeline] =
    await Promise.all([
      collectAll(
        github,
        github.rest.pulls.listReviews,
        { ...common, pull_number: pullNumber },
        source("reviews"),
      ),
      collectAll(
        github,
        github.rest.issues.listComments,
        { ...common, issue_number: pullNumber },
        source("comments"),
      ),
      collectAll(
        github,
        github.rest.reactions.listForIssue,
        { ...common, issue_number: pullNumber },
        source("pull request reactions"),
      ),
      collectAll(
        github,
        github.rest.issues.listEvents,
        { ...common, issue_number: pullNumber },
        source("pull request events"),
      ),
      collectAll(
        github,
        github.rest.repos.listCommitStatusesForRef,
        { ...common, ref: headSha },
        source("review statuses"),
      ),
      collectAll(
        github,
        github.rest.issues.listEventsForTimeline,
        { ...common, issue_number: pullNumber },
        source("pull request timeline"),
        MAX_TIMELINE_ITEMS,
      ),
    ]);
  const evidence = { reviews, comments, reactions, events, statuses, timeline };
  // Review threads only matter when they could excuse a current-head summary
  // whose findings come from the code review alone.
  if (!comments.some((comment) => isCodeOnlyFindingSummary(comment, headSha))) {
    return { ...evidence, reviewThreads: undefined };
  }
  // Threads must be no older than the comments, and nothing they depend on may
  // change while they are read: comments, then threads, then every review
  // summary again, then threads again. Any change fails the whole evidence
  // read instead of evaluating a mixed snapshot.
  const threads = await collectReviewThreads(
    github,
    common,
    pullNumber,
    source("review threads"),
  );
  await requireReviewSummariesUnchanged(
    github,
    common,
    comments,
    source("review summaries"),
  );
  const confirmed = await collectReviewThreads(
    github,
    common,
    pullNumber,
    source("review threads"),
  );
  if (!sameReviewThreads(threads, confirmed)) {
    throw new Error(`${source("review threads")} changed during the read`);
  }
  return { ...evidence, reviewThreads: threads };
}

function isCodeOnlyFindingSummary(comment, headSha) {
  const metadata = parseCompletedCodexSummary(comment)?.stateMetadata;
  return metadata?.codeFindings === true && !metadata.securityFindings &&
    metadata.head.toLowerCase() === headSha.toLowerCase();
}

async function requireReviewSummariesUnchanged(
  github,
  common,
  comments,
  source,
) {
  const summaries = comments.filter((comment) =>
    isPinnedBot(comment?.user, CODEX_LOGIN) &&
    typeof comment?.body === "string" &&
    comment.body.includes(CODEX_REVIEW_SUMMARY_MARKER)
  );
  if (summaries.length > MAX_REVIEW_SUMMARY_REREADS) {
    throw new Error(`${source} exceeded ${MAX_REVIEW_SUMMARY_REREADS} items`);
  }
  for (const comment of summaries) {
    if (!Number.isSafeInteger(comment?.id) || comment.id < 1) {
      throw new Error(`${source} returned malformed data`);
    }
    const current = await github.rest.issues.getComment({
      ...common,
      comment_id: comment.id,
    });
    if (
      current?.data?.id !== comment.id ||
      current?.data?.updated_at !== comment.updated_at ||
      current?.data?.body !== comment.body
    ) throw new Error(`${source} changed during the read`);
  }
}

function sameReviewThreads(left, right) {
  return left.length === right.length &&
    left.every((thread, index) => {
      const other = right[index];
      return thread.id === other.id &&
        thread.isResolved === other.isResolved &&
        thread.author?.__typename === other.author?.__typename &&
        thread.author?.login === other.author?.login &&
        thread.author?.databaseId === other.author?.databaseId;
    });
}

async function resolveCommitRef(github, common, ref) {
  try {
    const response = await github.rest.repos.getCommit({ ...common, ref });
    const sha = response?.data?.sha;
    if (!FULL_SHA.test(sha ?? "")) {
      throw new Error("Commit ref response has a malformed commit");
    }
    return sha;
  } catch (error) {
    if (
      typeof error === "object" && error !== null && error.status === 404
    ) return undefined;
    throw error;
  }
}

async function resolveQueueRefTarget(github, common, ref) {
  let response;
  try {
    response = await github.rest.git.getRef({ ...common, ref });
  } catch (error) {
    if (
      typeof error === "object" && error !== null && error.status === 404
    ) return undefined;
    throw error;
  }
  const sha = response?.data?.object?.sha;
  if (!FULL_SHA.test(sha ?? "")) {
    throw new Error("Merge queue ref response has a malformed commit");
  }
  return sha;
}

function mergeQueueTarget(queueRef, pullNumber) {
  const parsed = parseMergeQueuePullNumber(queueRef?.ref);
  if (parsed?.pullNumber !== pullNumber) return undefined;
  const mergeGroupSha = queueRef?.object?.sha;
  if (!FULL_SHA.test(mergeGroupSha ?? "")) {
    throw new Error("Merge queue ref has a malformed commit");
  }
  return {
    baseHeadSha: parsed.baseHeadSha,
    mergeGroupSha,
    key: mergeGroupSha.toLowerCase(),
    ref: queueRef.ref.startsWith("refs/")
      ? queueRef.ref.slice("refs/".length)
      : queueRef.ref,
  };
}

async function queueTargetIsActive({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  target,
}) {
  try {
    await requireActiveMergeQueueBinding({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      baseHeadSha: target.baseHeadSha,
      mergeGroupSha: target.mergeGroupSha,
    });
    return true;
  } catch {
    const liveTarget = await resolveQueueRefTarget(
      github,
      { owner, repo },
      target.ref,
    );
    return liveTarget?.toLowerCase() === target.key;
  }
}

async function publishQueueReviewResolutionFailure({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  pullUrl,
  queueRef,
  seen,
}) {
  const target = mergeQueueTarget(queueRef, pullNumber);
  if (!target || seen.has(target.key)) return;
  const common = { owner, repo };
  const currentHeadSha = await resolveCommitRef(
    github,
    common,
    `refs/pull/${pullNumber}/head`,
  );
  if (currentHeadSha?.toLowerCase() !== sourceHeadSha.toLowerCase()) return;
  if (
    !await queueTargetIsActive({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      target,
    })
  ) return;
  const finalSourceHeadSha = await resolveCommitRef(
    github,
    common,
    `refs/pull/${pullNumber}/head`,
  );
  if (finalSourceHeadSha?.toLowerCase() !== sourceHeadSha.toLowerCase()) return;
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: target.mergeGroupSha,
    state: "failure",
    context: AUTOMATED_REVIEW_STATUS_CONTEXT,
    description: `Could not revalidate review for PR #${pullNumber}`,
    target_url: pullUrl,
  });
  seen.add(target.key);
}

/** Fail one source head and every active queue commit derived from it. */
export async function publishReviewResolutionFailure({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  sourceStatusId = /** @type {number | undefined} */ (undefined),
  pullUrl = `https://github.com/${owner}/${repo}/pull/${pullNumber}`,
}) {
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new Error("Pull request number is invalid");
  }
  if (!FULL_SHA.test(sourceHeadSha)) {
    throw new Error("Pull request source commit is malformed");
  }
  if (sourceStatusId !== undefined && !isPositiveStatusId(sourceStatusId)) {
    throw new Error("Source review status identity is malformed");
  }
  const currentHeadSha = await resolveCommitRef(
    github,
    { owner, repo },
    `refs/pull/${pullNumber}/head`,
  );
  if (currentHeadSha?.toLowerCase() !== sourceHeadSha.toLowerCase()) {
    return { queueFailures: 0, skipped: true };
  }
  if (sourceStatusId === undefined) {
    await github.rest.repos.createCommitStatus({
      owner,
      repo,
      sha: sourceHeadSha,
      state: "failure",
      context: AUTOMATED_REVIEW_STATUS_CONTEXT,
      description: `PR#${pullNumber} review status unavailable`,
      target_url: pullUrl,
    });
  } else {
    const statuses = await collectAll(
      github,
      github.rest.repos.listCommitStatusesForRef,
      { owner, repo, ref: sourceHeadSha },
      "source review statuses",
    );
    const latestStatus = latestReviewGateStatusForPull(statuses, pullNumber);
    if (
      latestStatus?.id !== sourceStatusId ||
      latestStatus?.state !== "failure" ||
      !isPinnedBot(latestStatus?.creator, GITHUB_ACTIONS_LOGIN)
    ) {
      throw new Error("Source review failure changed before queue propagation");
    }
  }
  const refs = await collectAll(
    github,
    github.rest.git.listMatchingRefs,
    { owner, repo, ref: "heads/gh-readonly-queue/" },
    "merge queue refs",
  );
  const seen = new Set();
  for (const queueRef of refs) {
    await publishQueueReviewResolutionFailure({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      pullUrl,
      queueRef,
      seen,
    });
  }
  return { queueFailures: seen.size, skipped: false };
}

async function isCurrentlyTrustedHuman(
  github,
  { owner, repo, login, pullAuthor },
) {
  if (
    typeof login !== "string" || typeof pullAuthor !== "string" ||
    login === pullAuthor
  ) return false;
  try {
    const response = await github.rest.repos.getCollaboratorPermissionLevel({
      owner,
      repo,
      username: login,
    });
    return TRUSTED_PERMISSIONS.has(response?.data?.permission);
  } catch (error) {
    if (
      typeof error === "object" && error !== null && error.status === 404
    ) return false;
    throw error;
  }
}

/** Publish the review decision on the captured head after checking for drift. */
export async function publishAutomatedReviewStatus({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  pullUrl,
  reviewResetKey = /** @type {string | undefined} */ (undefined),
  reviewFailureCommentId = /** @type {number | undefined} */ (undefined),
  now = Date.now(),
  reviewTimeoutMs = /** @type {number | undefined} */ (undefined),
  queuePropagationPending = false,
  reviewEpochNotBefore = /** @type {string | undefined} */ (undefined),
  reviewEpochRunKey = /** @type {string | undefined} */ (undefined),
  reactionRetryAttempt = 0,
  waitForReaction = WAIT_FOR_REACTION,
  retrySnapshot = undefined,
}) {
  let review;
  let failure;
  let pullAuthor;
  let pullSnapshotUpdatedAt;
  let pullSnapshotLifecycle;
  let reevaluateReview;
  let baseBinding;
  let baseRef;
  let isDraft = false;
  let resetPending = false;
  let effectiveReviewResetKey = reviewResetKey;
  let existingPendingStatus;
  let existingTerminalStatus;
  let existingTerminalStatusIsLatest = false;
  let existingPropagationRetryStatus;
  let existingPropagationRetryKind;
  let existingPropagationRetryIsLatest = false;
  let reviewRequestKey;
  let reviewRequestEpochTime;
  let reviewBoundary;
  let reviewEpochAtEvaluation;
  let failureKind;
  let failureUrl;
  if (
    reviewResetKey !== undefined &&
    (typeof reviewResetKey !== "string" || !REQUEST_KEY.test(reviewResetKey))
  ) {
    failure = new Error("Review reset key is malformed");
  } else if (
    reviewFailureCommentId !== undefined &&
    (!Number.isSafeInteger(reviewFailureCommentId) ||
      reviewFailureCommentId < 1)
  ) {
    failure = new Error("Review failure comment identity is malformed");
  } else if (!Number.isFinite(now)) {
    failure = new Error("Review reconciliation time is invalid");
  } else if (
    reviewTimeoutMs !== undefined &&
    (!Number.isSafeInteger(reviewTimeoutMs) || reviewTimeoutMs < 1)
  ) {
    failure = new Error("Review timeout is invalid");
  } else if (
    !Number.isSafeInteger(reactionRetryAttempt) || reactionRetryAttempt < 0 ||
    reactionRetryAttempt > CODEX_REACTION_RETRY_DELAYS_MS.length ||
    typeof waitForReaction !== "function"
  ) {
    failure = new Error("Review reaction retry is invalid");
  } else if (!FULL_SHA.test(headSha)) {
    failure = new Error("Captured head is malformed");
  } else {
    try {
      const current = await github.rest.pulls.get({
        owner,
        repo,
        pull_number: pullNumber,
      });
      if (current?.data?.head?.sha !== headSha) {
        throw new Error(
          "Pull request head changed before checking review evidence",
        );
      }
      pullAuthor = current?.data?.user?.login;
      pullSnapshotUpdatedAt = current?.data?.updated_at;
      pullSnapshotLifecycle = pullRequestLifecycle(current?.data);
      baseBinding = pullRequestBaseBinding(current?.data);
      if (
        retrySnapshot !== undefined &&
        retrySnapshot?.baseBinding !== baseBinding
      ) throw new Error("Pull request base changed during reaction retry");
      baseRef = current?.data?.base?.ref;
      isDraft = current?.data?.draft === true;
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (!failure) {
    try {
      const common = { owner, repo };
      const {
        reviews,
        comments,
        reactions,
        events,
        statuses,
        timeline,
        reviewThreads,
      } = await collectAutomatedReviewEvidence(
        github,
        common,
        pullNumber,
        headSha,
      );
      effectiveReviewResetKey = durableReviewRequestKey(
        events,
        reviewResetKey,
        reviewEpochNotBefore,
        reviewEpochRunKey,
      );
      const resetRequested = effectiveReviewResetKey !== undefined &&
        hasReviewRequest(comments, headSha, effectiveReviewResetKey);
      const resetPublished = effectiveReviewResetKey !== undefined &&
        hasReviewReset(
          statuses,
          pullNumber,
          baseBinding,
          effectiveReviewResetKey,
        );
      resetPending = effectiveReviewResetKey !== undefined &&
        !resetRequested && !resetPublished;
      existingPendingStatus = latestPendingReviewStatus(
        statuses,
        pullNumber,
      );
      const reviewNotBefore = latestReviewResetTime(
        statuses,
        pullNumber,
        baseBinding,
      );
      reviewEpochAtEvaluation = latestReviewEpochChange(events);
      if (
        retrySnapshot !== undefined &&
        !sameReviewEpoch(
          retrySnapshot?.reviewEpoch,
          reviewEpochAtEvaluation,
        )
      ) throw new Error("Pull request lifecycle changed during reaction retry");
      reviewBoundary = activeReviewBoundary(
        latestReviewRequest(comments, headSha),
        reviewNotBefore,
        reviewEpochAtEvaluation,
      );
      const recoveredRunBoundRequest = latestRunBoundReviewRequestKey(
        statuses,
        pullNumber,
        baseBinding,
        reviewBoundary,
      );
      const runBoundRequest = runBoundRequestBelongsToBoundary(
          recoveredRunBoundRequest,
          reviewBoundary,
        )
        ? recoveredRunBoundRequest
        : undefined;
      reviewRequestKey = effectiveReviewResetKey ??
        runBoundRequest?.requestKey ??
        reviewRequestKeyFromBoundary(reviewBoundary);
      reviewRequestEpochTime = parseRunBoundReviewRequestKey(reviewRequestKey)
        ?.epochTime;
      const evidenceBoundary = runBoundRequest === undefined
        ? reviewBoundary
        : { time: runBoundRequest.createdAt, kind: "status" };
      if (
        !pendingStatusBelongsToReviewEpoch(
          existingPendingStatus,
          evidenceBoundary,
          pullNumber,
          baseBinding,
        )
      ) existingPendingStatus = undefined;
      existingTerminalStatus = latestTerminalReviewStatus(
        statuses,
        pullNumber,
        evidenceBoundary,
        comments,
        timeline,
        headSha,
      );
      existingTerminalStatusIsLatest = existingTerminalStatus?.id ===
        latestReviewGateStatusForPull(statuses, pullNumber)?.id;
      const propagationRetry = latestReviewPropagationRetryStatus(
        statuses,
        pullNumber,
        evidenceBoundary,
        comments,
        timeline,
        headSha,
        reviewRequestKey,
      );
      existingPropagationRetryStatus = propagationRetry?.status;
      existingPropagationRetryKind = propagationRetry?.failureKind;
      if (existingPropagationRetryKind === "request-unavailable") {
        existingPendingStatus = undefined;
      }
      existingPropagationRetryIsLatest = propagationRetry?.status?.id ===
        latestReviewGateStatusForPull(statuses, pullNumber)?.id;
      const runBoundResetPending = resetPending &&
        parseRunBoundReviewRequestKey(effectiveReviewResetKey) !== undefined;
      if (
        !isDraft &&
        (!resetPending ||
          (!runBoundResetPending &&
            REVIEW_EPOCH_EVENTS.has(reviewBoundary?.kind)))
      ) {
        const evaluateReview = (evidence) =>
          findAutomatedReview(
            evidence,
            headSha,
            (ref) => resolveCommitRef(github, common, ref),
            (login) =>
              isCurrentlyTrustedHuman(github, {
                ...common,
                login,
                pullAuthor,
              }),
            reviewNotBefore,
            runBoundRequest !== undefined,
          );
        review = await evaluateReview(
          { reviews, comments, reactions, events, timeline, reviewThreads },
        );
        // Reads the evidence again when the pull request changed during this check.
        reevaluateReview = async () => {
          const fresh = await collectAutomatedReviewEvidence(
            github,
            common,
            pullNumber,
            headSha,
          );
          return evaluateReview({
            reviews: fresh.reviews,
            comments: fresh.comments,
            reactions: fresh.reactions,
            events: fresh.events,
            timeline: fresh.timeline,
            reviewThreads: fresh.reviewThreads,
          });
        };
        if (
          !review &&
          reactionRetryAttempt < CODEX_REACTION_RETRY_DELAYS_MS.length
        ) {
          const summaryBoundary = activeReviewBoundary(
            latestReviewRequest(comments, headSha),
            reviewNotBefore,
            reviewEpochAtEvaluation,
            runBoundRequest !== undefined,
          );
          let waitsForReaction = false;
          for (const comment of comments) {
            const summary = await resolvedCompletedCodexSummary(
              comment,
              headSha,
              summaryBoundary,
              (ref) => resolveCommitRef(github, common, ref),
            );
            if (
              summary &&
              !summary.stateMetadata?.hasFindings &&
              (!summary.stateMetadata || summary.stateMetadata.clean) &&
              !codexCompletionReaction(reactions, summary, summaryBoundary)
            ) {
              waitsForReaction = true;
              break;
            }
          }
          if (waitsForReaction) {
            await waitForReaction(
              CODEX_REACTION_RETRY_DELAYS_MS[reactionRetryAttempt],
            );
            return publishAutomatedReviewStatus({
              github,
              owner,
              repo,
              pullNumber,
              headSha,
              pullUrl,
              reviewResetKey,
              reviewFailureCommentId,
              now,
              reviewTimeoutMs,
              queuePropagationPending,
              reviewEpochNotBefore,
              reviewEpochRunKey,
              reactionRetryAttempt: reactionRetryAttempt + 1,
              waitForReaction,
              retrySnapshot: {
                baseBinding,
                reviewEpoch: reviewEpochAtEvaluation,
              },
            });
          }
        }
        if (!review) {
          if (
            existingPropagationRetryStatus &&
            existingPropagationRetryKind !== "request-unavailable"
          ) {
            failure = new Error(
              "Automated review queue propagation is pending",
            );
            failureKind = existingPropagationRetryKind;
            failureUrl = typeof existingPropagationRetryStatus.target_url ===
                "string"
              ? existingPropagationRetryStatus.target_url
              : undefined;
          } else {
            const usageLimit = latestCodexUsageLimit(
              comments,
              evidenceBoundary,
              reviewFailureCommentId,
              timeline,
              headSha,
            );
            if (usageLimit) {
              failure = new Error("Automated review was rate limited");
              failureKind = "rate-limited";
              failureUrl = typeof usageLimit.html_url === "string"
                ? usageLimit.html_url
                : undefined;
            } else if (
              existingPendingStatus &&
              reviewTimeoutMs !== undefined &&
              pendingReviewAge(existingPendingStatus, now) >= reviewTimeoutMs
            ) {
              failure = new Error("Automated review timed out");
              failureKind = "timed-out";
            }
            if (!failure && existingTerminalStatus) {
              failureKind = existingTerminalStatus.description.endsWith(
                  "rate limited",
                )
                ? "rate-limited"
                : "timed-out";
              failure = new Error(
                failureKind === "rate-limited"
                  ? "Automated review remains rate limited"
                  : "Automated review remains timed out",
              );
              failureUrl = typeof existingTerminalStatus.target_url ===
                  "string"
                ? existingTerminalStatus.target_url
                : undefined;
            }
          }
        }
      }
    } catch (error) {
      review = undefined;
      failure = error instanceof Error ? error : new Error(String(error));
    }
  }

  try {
    const current = await github.rest.pulls.get({
      owner,
      repo,
      pull_number: pullNumber,
    });
    if (current?.data?.head?.sha !== headSha) {
      review = undefined;
      throw new Error(
        "Pull request head changed while checking review evidence",
      );
    }
    if (pullRequestBaseBinding(current?.data) !== baseBinding) {
      review = undefined;
      throw new Error(
        "Pull request base changed while checking review evidence",
      );
    }
    if (review && pullSnapshotAdvanced(pullSnapshotUpdatedAt, current)) {
      // A lifecycle change whose event the events API has not listed yet already shows in the
      // pull request's own draft and open state.
      if (pullRequestLifecycle(current?.data) !== pullSnapshotLifecycle) {
        throw new Error(
          "Pull request lifecycle changed while checking review evidence",
        );
      }
      // Other activity (a comment, reaction, finding or summary edit) is accepted only if the
      // evidence read again still proves a clean review of this head.
      const refreshed = await reevaluateReview?.();
      if (!refreshed) {
        throw new Error(
          "Pull request changed while checking review evidence",
        );
      }
      review = refreshed;
    }
    if (review) {
      const finalEvents = await collectAll(
        github,
        github.rest.issues.listEvents,
        { owner, repo, issue_number: pullNumber },
        "final pull request events",
      );
      if (
        !sameReviewEpoch(
          reviewEpochAtEvaluation,
          latestReviewEpochChange(finalEvents),
        )
      ) {
        review = undefined;
        throw new Error(
          "Pull request lifecycle changed while checking review evidence",
        );
      }
    }
  } catch (error) {
    review = undefined;
    failure = error instanceof Error ? error : new Error(String(error));
    failureKind = undefined;
    failureUrl = undefined;
  }

  // No proof for the captured head is the normal state right after a push,
  // while the review bots are still working. Publish pending only for that
  // absent-evidence case: a required pending status blocks merging exactly
  // like a failure and resolves once proof for the head arrives. Malformed
  // heads, pagination caps, ambiguous status ownership, head drift, and API
  // failures stay failures so they are looked at, not waited out.
  let state = "pending";
  if (failure) state = "failure";
  else if (review) state = "success";

  let description;
  if (failure && existingPropagationRetryStatus) {
    description = existingPropagationRetryStatus.description;
  } else if (failure) {
    description = queuePropagationPending
      ? reviewPropagationRetryDescription(
        pullNumber,
        failureKind ?? "unavailable",
        reviewRequestKey,
      )
      : reviewFailureDescription(
        pullNumber,
        failureKind ?? "unavailable",
      );
  } else if (review) {
    description = `PR#${pullNumber} base:${baseBinding} by:${review.reviewer}`;
  } else if (resetPending) {
    description = reviewResetDescription(
      pullNumber,
      baseBinding,
      effectiveReviewResetKey,
    );
  } else if (isDraft) description = draftReviewStatusDescription(pullNumber);
  else {
    description = `PR#${pullNumber} waits for review ${headSha.slice(0, 12)}`;
  }
  if (
    state === "failure" &&
    existingPropagationRetryIsLatest &&
    existingPropagationRetryStatus?.description === description &&
    isPositiveStatusId(existingPropagationRetryStatus.id)
  ) {
    return {
      state,
      review,
      failure,
      description,
      baseRef,
      statusId: existingPropagationRetryStatus.id,
      targetUrl: existingPropagationRetryStatus.target_url,
    };
  }
  if (
    state === "failure" &&
    existingTerminalStatusIsLatest &&
    existingTerminalStatus?.description === description &&
    isPositiveStatusId(existingTerminalStatus.id)
  ) {
    return {
      state,
      review,
      failure,
      description,
      baseRef,
      statusId: existingTerminalStatus.id,
    };
  }
  if (
    state === "pending" &&
    canReusePendingStatus(
      existingPendingStatus,
      pullNumber,
      isDraft,
      resetPending,
    )
  ) {
    return {
      state,
      review,
      failure,
      description: existingPendingStatus.description,
      baseRef,
      statusId: existingPendingStatus.id,
      reviewRequestKey,
      reviewRequestEpochTime,
    };
  }
  let targetUrl = failureUrl ?? review?.url ?? pullUrl;
  const statusResponse = await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: headSha,
    state,
    context: AUTOMATED_REVIEW_STATUS_CONTEXT,
    description,
    target_url: targetUrl,
  });
  let statusId = statusResponse?.data?.id;
  if (state === "success" && !isPositiveStatusId(statusId)) {
    failure = new TypeError("Published review status identity is malformed");
    state = "failure";
    review = undefined;
    description = queuePropagationPending
      ? reviewPropagationRetryDescription(
        pullNumber,
        "unavailable",
        reviewRequestKey,
      )
      : reviewFailureDescription(pullNumber, "unavailable");
    targetUrl = pullUrl;
    const failureResponse = await github.rest.repos.createCommitStatus({
      owner,
      repo,
      sha: headSha,
      state,
      context: AUTOMATED_REVIEW_STATUS_CONTEXT,
      description,
      target_url: pullUrl,
    });
    statusId = failureResponse?.data?.id;
    if (!isPositiveStatusId(statusId)) {
      throw failure;
    }
  }
  if (statusId !== undefined && !isPositiveStatusId(statusId)) {
    throw new TypeError("Published review status identity is malformed");
  }
  return {
    state,
    review,
    failure,
    description,
    baseRef,
    statusId,
    targetUrl,
    reviewRequestKey,
    reviewRequestEpochTime,
  };
}

function requireReviewTimeoutInputs(now, reviewTimeoutMs) {
  if (!Number.isFinite(now)) {
    throw new TypeError("Review timeout discovery time is invalid");
  }
  if (!Number.isSafeInteger(reviewTimeoutMs) || reviewTimeoutMs < 1) {
    throw new TypeError("Review timeout is invalid");
  }
}

/** Discover current non-draft pull request heads whose review status expired. */
const TIMED_OUT_AUTOMATED_REVIEWS_QUERY = `
  query TimedOutAutomatedReviews(
    $owner: String!
    $repo: String!
    $cursor: String
  ) {
    repository(owner: $owner, name: $repo) {
      pullRequests(
        first: 50
        after: $cursor
        states: OPEN
        orderBy: { field: UPDATED_AT, direction: DESC }
      ) {
        nodes {
          number
          isDraft
          headRefOid
          commits(last: 1) {
            nodes {
              commit {
                status {
                  contexts {
                    context
                    state
                    description
                    createdAt
                    creator {
                      __typename
                      login
                      ... on Bot {
                        databaseId
                      }
                    }
                  }
                }
              }
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

function reviewTimeoutContext(pull, pullNumber) {
  const commitNodes = pull?.commits?.nodes;
  if (!Array.isArray(commitNodes)) {
    throw new TypeError(`PR #${pullNumber} commit rollup is malformed`);
  }
  const status = commitNodes[0]?.commit?.status;
  if (status == null) return undefined;
  const contexts = status?.contexts;
  if (!Array.isArray(contexts)) {
    throw new TypeError(`PR #${pullNumber} status rollup is malformed`);
  }
  const descriptionPrefix = `PR#${pullNumber} `;
  return contexts.find((context) => {
    if (
      context?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
      !isPinnedGraphqlBot(context?.creator, GITHUB_ACTIONS_LOGIN) ||
      typeof context?.description !== "string"
    ) return false;
    if (context.state === "PENDING") {
      return context.description.startsWith(descriptionPrefix) &&
        context.description !== draftReviewStatusDescription(pullNumber);
    }
    return context.state === "FAILURE" &&
      (context.description ===
          reviewFailureDescription(pullNumber, "unavailable") ||
        reviewFailureKindFromDescription(
            context.description,
            pullNumber,
            true,
          ) !== undefined);
  });
}

function openPullRequestPage(response) {
  const pullRequests = response?.repository?.pullRequests;
  if (!Array.isArray(pullRequests?.nodes)) {
    throw new TypeError("Open pull request rollup is malformed");
  }
  const pageInfo = pullRequests?.pageInfo;
  if (pageInfo?.hasNextPage !== true) {
    return { nodes: pullRequests.nodes, cursor: undefined };
  }
  if (typeof pageInfo?.endCursor !== "string" || !pageInfo.endCursor) {
    throw new TypeError("Open pull request cursor is malformed");
  }
  return { nodes: pullRequests.nodes, cursor: pageInfo.endCursor };
}

function timedOutReviewTarget(pull, now, reviewTimeoutMs) {
  if (pull?.isDraft === true) return undefined;
  const pullNumber = pull?.number;
  const headSha = pull?.headRefOid;
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new TypeError("Open pull request number is invalid");
  }
  if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) {
    throw new TypeError(`PR #${pullNumber} head commit is invalid`);
  }
  const timeoutContext = reviewTimeoutContext(pull, pullNumber);
  if (!timeoutContext) return undefined;
  if (timeoutContext.state === "FAILURE") {
    return { pullNumber, headSha: headSha.toLowerCase() };
  }
  const createdAt = Date.parse(timeoutContext?.createdAt ?? "");
  if (Number.isFinite(createdAt) && now - createdAt < reviewTimeoutMs) {
    return undefined;
  }
  return { pullNumber, headSha: headSha.toLowerCase() };
}

function appendTimedOutReviewTargets(
  targets,
  pulls,
  now,
  reviewTimeoutMs,
) {
  for (const pull of pulls) {
    const target = timedOutReviewTarget(pull, now, reviewTimeoutMs);
    if (target) targets.push(target);
  }
}

function boundedRotatingTimeoutTargets(targets, now) {
  if (targets.length <= MAX_TIMEOUT_TARGETS_PER_RUN) return targets;
  const batchCount = Math.ceil(
    targets.length / MAX_TIMEOUT_TARGETS_PER_RUN,
  );
  const batch = Math.floor(now / TIMEOUT_DISCOVERY_ROTATION_MS) % batchCount;
  const start = batch * MAX_TIMEOUT_TARGETS_PER_RUN;
  return Array.from(
    { length: MAX_TIMEOUT_TARGETS_PER_RUN },
    (_, index) => targets[(start + index) % targets.length],
  );
}

export async function findTimedOutAutomatedReviews({
  github,
  owner,
  repo,
  now = Date.now(),
  reviewTimeoutMs = AUTOMATED_REVIEW_TIMEOUT_MS,
}) {
  requireReviewTimeoutInputs(now, reviewTimeoutMs);
  const targets = [];
  let cursor;
  for (let page = 0; page < MAX_TIMEOUT_DISCOVERY_PAGES; page += 1) {
    const response = await github.graphql(TIMED_OUT_AUTOMATED_REVIEWS_QUERY, {
      owner,
      repo,
      cursor,
    });
    const pageResult = openPullRequestPage(response);
    appendTimedOutReviewTargets(
      targets,
      pageResult.nodes,
      now,
      reviewTimeoutMs,
    );
    if (pageResult.cursor === undefined) {
      return boundedRotatingTimeoutTargets(targets, now);
    }
    cursor = pageResult.cursor;
  }
  throw new Error("Timeout discovery exceeded 1,000 open pull requests");
}

function storedReviewPropagationRetry(statuses, pullNumber) {
  const latestStatus = latestReviewGateStatusForPull(statuses, pullNumber);
  let status = latestStatus;
  let failureKind = reviewFailureKindFromDescription(
    status?.description,
    pullNumber,
    true,
  );
  if (
    failureKind === undefined &&
    isTrustedOperationalReviewFailure(latestStatus, pullNumber)
  ) {
    status = statuses.find((candidate) =>
      candidate?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
      candidate?.state === "failure" &&
      isPinnedBot(candidate?.creator, GITHUB_ACTIONS_LOGIN) &&
      reviewFailureKindFromDescription(
          candidate?.description,
          pullNumber,
          true,
        ) !== undefined
    );
    failureKind = reviewFailureKindFromDescription(
      status?.description,
      pullNumber,
      true,
    );
  }
  if (
    status?.state !== "failure" ||
    !isPositiveStatusId(status?.id) ||
    !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN)
  ) return undefined;
  if (failureKind === undefined) return undefined;
  return { status, failureKind };
}

function reviewPropagationRetryHasBoundaryProof(
  retry,
  {
    statuses,
    pullNumber,
    boundary,
    comments,
    timeline,
    headSha,
    reviewRequestKey,
  },
) {
  if (boundary === undefined) return true;
  if (retry.failureKind === "rate-limited") {
    return terminalStatusHasBoundaryProof(
      retry.status,
      comments,
      boundary,
      timeline,
      headSha,
    );
  }
  if (retry.failureKind === "timed-out") {
    return pendingHistoryHasBoundaryProof(
      statuses,
      pullNumber,
      boundary,
      retry.status,
    );
  }
  const retryEpoch = reviewPropagationRetryEpoch(
    retry.status?.description,
    pullNumber,
  );
  if (retryEpoch !== undefined) {
    return retryEpoch.token === reviewEpochToken(reviewRequestKey);
  }
  const createdAt = Date.parse(retry.status?.created_at ?? "");
  return Number.isFinite(createdAt) && createdAt >= boundary.time;
}

function latestReviewPropagationRetryStatus(
  statuses,
  pullNumber,
  boundary,
  comments = [],
  timeline = [],
  headSha = "",
  reviewRequestKey = /** @type {string | undefined} */ (undefined),
) {
  const retry = storedReviewPropagationRetry(statuses, pullNumber);
  return retry &&
      reviewPropagationRetryHasBoundaryProof(
        retry,
        {
          statuses,
          pullNumber,
          boundary,
          comments,
          timeline,
          headSha,
          reviewRequestKey,
        },
      )
    ? retry
    : undefined;
}

async function finalizeReviewFailureStatus({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  failureKind,
  targetUrl,
}) {
  const description = failureKind === "unavailable"
    ? `${
      reviewFailureDescription(pullNumber, failureKind)
    }${REVIEW_RETRY_FINALIZED_SUFFIX}`
    : reviewFailureDescription(pullNumber, failureKind);
  const response = await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: headSha,
    state: "failure",
    context: AUTOMATED_REVIEW_STATUS_CONTEXT,
    description,
    target_url: targetUrl,
  });
  const statusId = response?.data?.id;
  if (!isPositiveStatusId(statusId)) {
    throw new TypeError("Final review failure status identity is malformed");
  }
  return { description, statusId };
}

async function currentReviewPropagationRetry({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
}) {
  const common = { owner, repo };
  const [statuses, comments, events, timeline] = await Promise.all([
    collectAll(
      github,
      github.rest.repos.listCommitStatusesForRef,
      { ...common, ref: headSha },
      "final review statuses",
    ),
    collectAll(
      github,
      github.rest.issues.listComments,
      { ...common, issue_number: pullNumber },
      "final review comments",
    ),
    collectAll(
      github,
      github.rest.issues.listEvents,
      { ...common, issue_number: pullNumber },
      "final review events",
    ),
    collectAll(
      github,
      github.rest.issues.listEventsForTimeline,
      { ...common, issue_number: pullNumber },
      "final review timeline",
      MAX_TIMELINE_ITEMS,
    ),
  ]);
  const boundary = latestReviewEpochChange(events);
  return latestReviewPropagationRetryStatus(
    statuses,
    pullNumber,
    boundary,
    comments,
    timeline,
    headSha,
    reviewRequestKeyFromBoundary(boundary),
  );
}

export async function publishReviewPropagationRetryStatus({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  failureKind,
  targetUrl,
  reviewRequestKey = /** @type {string | undefined} */ (undefined),
}) {
  const description = reviewPropagationRetryDescription(
    pullNumber,
    failureKind,
    reviewRequestKey,
  );
  const response = await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: headSha,
    state: "failure",
    context: AUTOMATED_REVIEW_STATUS_CONTEXT,
    description,
    target_url: targetUrl,
  });
  const statusId = response?.data?.id;
  if (!isPositiveStatusId(statusId)) {
    throw new TypeError(
      "Review propagation retry status identity is malformed",
    );
  }
  return { description, statusId };
}

async function propagateAndFinalizeReviewFailure({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  sourceStatusId,
  failureKind,
  targetUrl,
}) {
  const resolution = await publishReviewResolutionFailure({
    github,
    owner,
    repo,
    pullNumber,
    sourceHeadSha: headSha,
    sourceStatusId,
  });
  const currentRetry = await currentReviewPropagationRetry({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
  });
  if (currentRetry?.status?.id !== sourceStatusId) {
    return {
      resolution,
      description: reviewFailureDescription(pullNumber, failureKind, true),
      statusId: sourceStatusId,
      finalized: false,
    };
  }
  if (failureKind === "request-unavailable") {
    return {
      resolution,
      description: currentRetry.status.description,
      statusId: sourceStatusId,
      finalized: false,
    };
  }
  const finalStatus = await finalizeReviewFailureStatus({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    failureKind,
    targetUrl,
  });
  return { resolution, ...finalStatus, finalized: true };
}

/** Propagate one published retry marker, then restore its terminal diagnosis. */
export async function completeReviewFailurePropagation({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  sourceStatusId,
  description,
  targetUrl,
}) {
  if (!isPositiveStatusId(sourceStatusId)) {
    throw new Error("Review failure retry status identity is malformed");
  }
  const failureKind = reviewFailureKindFromDescription(
    description,
    pullNumber,
    true,
  );
  if (failureKind === undefined) {
    throw new Error("Review failure retry description is malformed");
  }
  return propagateAndFinalizeReviewFailure({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    sourceStatusId,
    failureKind,
    targetUrl,
  });
}

async function completeExpiredReviewFailure({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  pullUrl,
  result,
  retrying,
}) {
  const failureKind = reviewFailureKindFromDescription(
    result.description,
    pullNumber,
    true,
  );
  if (failureKind === undefined || !isPositiveStatusId(result.statusId)) {
    throw new Error("Review failure retry status is malformed");
  }
  const propagated = await propagateAndFinalizeReviewFailure({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    sourceStatusId: result.statusId,
    failureKind,
    targetUrl: result.targetUrl ?? pullUrl,
  });
  return {
    ...result,
    ...propagated,
    expired: true,
    retried: retrying,
  };
}

async function preserveTimedOutQueueRetry({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  pullUrl,
  result,
  retryStatus,
}) {
  return publishReviewPropagationRetryStatus({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    failureKind: result.state === "success"
      ? retryStatus?.failureKind ?? "unavailable"
      : "unavailable",
    targetUrl: typeof retryStatus?.status?.target_url === "string"
      ? retryStatus.status.target_url
      : result.targetUrl ?? pullUrl,
    reviewRequestKey: result.reviewRequestKey,
  });
}

async function requestTimedOutAutomatedReview({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  pullUrl,
  result,
}) {
  if (result.state !== "pending") return undefined;
  try {
    return await requestAutomatedReview({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      requestKey: result.reviewRequestKey,
      reviewEpochNotAfter: Number.isFinite(result.reviewRequestEpochTime)
        ? new Date(result.reviewRequestEpochTime).toISOString()
        : undefined,
      validateRequestEpoch: result.reviewRequestKey !== undefined,
      revalidateReviewEvidence: true,
    });
  } catch (error) {
    await publishReviewPropagationRetryStatus({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      failureKind: "request-unavailable",
      targetUrl: result.targetUrl ?? pullUrl,
      reviewRequestKey: result.reviewRequestKey,
    });
    throw error;
  }
}

async function reconcileTimedOutReviewQueue({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  pullUrl,
  result,
  retryStatus,
}) {
  const preserveQueueRetry = () =>
    preserveTimedOutQueueRetry({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      pullUrl,
      result,
      retryStatus,
    });
  let queueResults;
  try {
    queueResults = await reconcileActiveMergeGroupReviewStatuses({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha: headSha,
      baseRef: result.baseRef,
    });
  } catch (error) {
    await preserveQueueRetry();
    throw error;
  }
  const queueFailures =
    queueResults.filter((entry) => entry?.state === "failure").length;
  if (result.state === "success" && queueFailures > 0) {
    await preserveQueueRetry();
    throw new Error(
      `${queueFailures} active merge queue review failed`,
    );
  }
  const reviewRequest = await requestTimedOutAutomatedReview({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    pullUrl,
    result,
  });
  return {
    ...result,
    expired: false,
    reason: result.state === "success" ? "reviewed" : "revalidated",
    queueResults,
    reviewRequest,
  };
}

/** Revalidate one discovered timeout and publish under the per-pull lock. */
export async function expireTimedOutAutomatedReview({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  now = Date.now(),
  reviewTimeoutMs = AUTOMATED_REVIEW_TIMEOUT_MS,
}) {
  requireReviewTimeoutInputs(now, reviewTimeoutMs);
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new TypeError("Timed-out pull request number is invalid");
  }
  if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) {
    throw new TypeError("Timed-out pull request head is invalid");
  }
  const response = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  const pull = response?.data;
  if (
    pull?.state !== "open" ||
    typeof pull?.head?.sha !== "string" ||
    pull.head.sha.toLowerCase() !== headSha.toLowerCase()
  ) return { expired: false, reason: "stale-head" };
  if (pull?.draft === true) return { expired: false, reason: "draft" };

  const statuses = await collectAll(
    github,
    github.rest.repos.listCommitStatusesForRef,
    { owner, repo, ref: headSha },
    "timeout review statuses",
  );
  const pullUrl = typeof pull.html_url === "string"
    ? pull.html_url
    : `https://github.com/${owner}/${repo}/pull/${pullNumber}`;
  const retryStatus = latestReviewPropagationRetryStatus(
    statuses,
    pullNumber,
  );
  const retrying = retryStatus !== undefined;
  const operationalFailure = isTrustedOperationalReviewFailure(
    latestReviewGateStatusForPull(statuses, pullNumber),
    pullNumber,
  );
  const recovering = retrying || operationalFailure;
  const pendingStatus = latestPendingReviewStatus(statuses, pullNumber);
  if (!recovering && !pendingStatus) {
    return { expired: false, reason: "status-changed" };
  }
  if (
    !recovering && pendingReviewAge(pendingStatus, now) < reviewTimeoutMs
  ) {
    return { expired: false, reason: "not-expired" };
  }

  const result = await publishAutomatedReviewStatus({
    github,
    owner,
    repo,
    pullNumber,
    headSha,
    pullUrl,
    now,
    reviewTimeoutMs,
    queuePropagationPending: true,
  });
  if (result.state === "failure") {
    return completeExpiredReviewFailure({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      pullUrl,
      result,
      retrying,
    });
  }
  if (typeof result.baseRef === "string") {
    return reconcileTimedOutReviewQueue({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      pullUrl,
      result,
      retryStatus,
    });
  }
  return { ...result, expired: false, reason: "revalidated" };
}

/**
 * Mark the current head of one pull request as unverified review proof.
 *
 * A revocation event - a Codex finding, a deleted verdict comment, a
 * dismissed approval - is consumed by the run that observes it. When that run
 * cannot resolve its target or publish a status, the older success stays on
 * the head, and a later merge group reuses that cached success as if nothing
 * had been revoked. Writing failures for the current head and its active
 * queue commits keeps every gate closed until a later event recomputes real
 * evidence.
 */
export async function invalidateReviewProof({
  github,
  owner,
  repo,
  pullNumber,
  expectedHeadSha = /** @type {string | undefined} */ (undefined),
  reconciliationStatusId = /** @type {number | undefined} */ (undefined),
}) {
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new Error("Pull request number is invalid");
  }
  if (expectedHeadSha !== undefined && !FULL_SHA.test(expectedHeadSha)) {
    throw new Error("Expected pull request head commit is invalid");
  }
  if (
    reconciliationStatusId !== undefined &&
    (!Number.isSafeInteger(reconciliationStatusId) ||
      reconciliationStatusId < 0)
  ) {
    throw new Error("Reconciliation status identity is invalid");
  }
  const response = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  const resolvedHeadSha = response?.data?.head?.sha;
  if (typeof resolvedHeadSha !== "string" || !FULL_SHA.test(resolvedHeadSha)) {
    throw new Error("Could not resolve the pull request head commit");
  }
  const headSha = resolvedHeadSha.toLowerCase();
  const description = `PR#${pullNumber} review status unavailable`;
  let sourceStatusId;
  if (
    expectedHeadSha !== undefined &&
    headSha !== expectedHeadSha.toLowerCase()
  ) {
    return {
      headSha: expectedHeadSha.toLowerCase(),
      description,
      queueFailures: 0,
      skipped: true,
    };
  }
  if (reconciliationStatusId !== undefined) {
    const statuses = await collectAll(
      github,
      github.rest.repos.listCommitStatusesForRef,
      { owner, repo, ref: headSha },
      "review statuses",
    );
    const latestStatus = latestReviewGateStatusForPull(statuses, pullNumber);
    sourceStatusId = latestReviewPropagationRetryStatus(
      statuses,
      pullNumber,
    )?.status?.id;
    if (
      Number.isSafeInteger(latestStatus?.id) &&
      latestStatus.id !== reconciliationStatusId &&
      trustedReviewGateReviewer(
          latestStatus,
          pullNumber,
          pullRequestBaseBinding(response?.data),
        ) !== undefined
    ) {
      return {
        headSha,
        description,
        queueFailures: 0,
        skipped: true,
      };
    }
  }
  const result = await publishReviewResolutionFailure({
    github,
    owner,
    repo,
    pullNumber,
    sourceHeadSha: headSha,
    sourceStatusId,
    pullUrl: typeof response?.data?.html_url === "string"
      ? response.data.html_url
      : undefined,
  });
  return { headSha, description, ...result };
}

/** Extract the pull request and base commit represented by a merge queue ref. */
export function parseMergeQueuePullNumber(headRef) {
  if (typeof headRef !== "string") return undefined;
  const match =
    /^(?:refs\/heads\/)?gh-readonly-queue\/.+\/pr-([1-9]\d*)-([0-9a-f]{40})$/i
      .exec(
        headRef,
      );
  if (!match) return undefined;
  const pullNumber = Number(match[1]);
  return Number.isSafeInteger(pullNumber)
    ? { pullNumber, baseHeadSha: match[2].toLowerCase() }
    : undefined;
}

/** Select the boundary captured by the publisher that actually failed. */
export function selectMergeGroupFailureStatusBoundary({
  targetResult,
  targetStatusId,
  publisherStatusId,
}) {
  const statusId = targetResult === "success" &&
      publisherStatusId !== undefined
    ? publisherStatusId
    : targetStatusId;
  return Number.isSafeInteger(statusId) && statusId >= 0 ? statusId : undefined;
}

/** Preserve a trusted merge-group success written after one run's boundary. */
export function shouldPreserveLaterMergeGroupSuccess({
  latestStatus,
  reconciliationStatusId,
  pullNumber,
}) {
  return Number.isSafeInteger(reconciliationStatusId) &&
    reconciliationStatusId >= 0 &&
    Number.isSafeInteger(pullNumber) && pullNumber >= 1 &&
    Number.isSafeInteger(latestStatus?.id) &&
    latestStatus.id !== reconciliationStatusId &&
    latestStatus?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
    latestStatus?.state === "success" &&
    isPinnedBot(latestStatus?.creator, GITHUB_ACTIONS_LOGIN) &&
    latestStatus?.description ===
      `Reused exact-head review for PR #${pullNumber}`;
}

function assertMergeGroupInputs({
  pullNumber,
  sourceHeadSha,
  baseHeadSha,
  mergeGroupSha,
}) {
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new Error("Merge queue pull request number is invalid");
  }
  if (!FULL_SHA.test(mergeGroupSha)) {
    throw new Error("Merge group commit is malformed");
  }
  if (!FULL_SHA.test(sourceHeadSha)) {
    throw new Error("Merge queue source commit is malformed");
  }
  if (!FULL_SHA.test(baseHeadSha)) {
    throw new Error("Merge queue base commit is malformed");
  }
}

function trustedReviewGateReviewer(status, pullNumber, baseBinding) {
  if (
    status?.context !== AUTOMATED_REVIEW_STATUS_CONTEXT ||
    status?.state !== "success" ||
    !isPinnedBot(status?.creator, GITHUB_ACTIONS_LOGIN) ||
    typeof status?.description !== "string"
  ) return undefined;
  const prefix = `PR#${pullNumber} base:${baseBinding} by:`;
  if (status.description === `${prefix}${CODEX_LOGIN}`) return CODEX_LOGIN;
  if (!status.description.startsWith(prefix)) return undefined;
  const reviewer = status.description.slice(prefix.length);
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(reviewer)
    ? reviewer
    : undefined;
}

function latestReviewGateStatusForPull(statuses, pullNumber) {
  const prefix = `PR#${pullNumber} `;
  return statuses.find((status) =>
    status?.context === AUTOMATED_REVIEW_STATUS_CONTEXT &&
    typeof status?.description === "string" &&
    status.description.startsWith(prefix)
  );
}

const ACTIVE_MERGE_QUEUE_BINDING_QUERY = `
  query ActiveMergeQueueBinding($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        number
        state
        headRefOid
        baseRefName
        mergeQueueEntry {
          baseCommit { oid }
          headCommit { oid }
        }
      }
    }
  }
`;

async function requireActiveMergeQueueBinding({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseHeadSha,
  mergeGroupSha,
}) {
  const response = await github.graphql(ACTIVE_MERGE_QUEUE_BINDING_QUERY, {
    owner,
    repo,
    number: pullNumber,
  });
  const pull = response?.repository?.pullRequest;
  const entry = pull?.mergeQueueEntry;
  const liveBaseHeadSha = entry?.baseCommit?.oid;
  const queueHeadSha = entry?.headCommit?.oid;
  const baseRef = pull?.baseRefName;
  const normalizedBaseHeadSha = baseHeadSha.toLowerCase();
  if (
    pull?.number !== pullNumber || pull?.state !== "OPEN" ||
    pull?.headRefOid?.toLowerCase() !== sourceHeadSha.toLowerCase() ||
    liveBaseHeadSha?.toLowerCase() !== normalizedBaseHeadSha ||
    queueHeadSha?.toLowerCase() !== mergeGroupSha.toLowerCase() ||
    typeof baseRef !== "string" || baseRef.length === 0 ||
    baseRef.length > 1024 || baseRef.includes("\0")
  ) {
    throw new Error(
      "Merge group is not bound to the current pull request head",
    );
  }
  const ref =
    `heads/gh-readonly-queue/${baseRef}/pr-${pullNumber}-${normalizedBaseHeadSha}`;
  const parsed = parseMergeQueuePullNumber(`refs/${ref}`);
  if (
    parsed?.pullNumber !== pullNumber ||
    parsed?.baseHeadSha !== normalizedBaseHeadSha
  ) {
    throw new Error("Merge queue ref identity is malformed");
  }
  const liveRef = await github.rest.git.getRef({ owner, repo, ref });
  if (
    liveRef?.data?.object?.sha?.toLowerCase() !== mergeGroupSha.toLowerCase()
  ) {
    throw new Error("Merge queue ref no longer targets this merge group");
  }
}

async function readMergeGroupSourceEvidence({
  github,
  common,
  pullNumber,
  sourceHeadSha,
}) {
  return collectAutomatedReviewEvidence(
    github,
    common,
    pullNumber,
    sourceHeadSha,
    "source ",
  );
}

async function requireCurrentAutomatedReview({
  github,
  common,
  evidence,
  sourceHeadSha,
  pull,
  pullNumber,
  baseBinding,
}) {
  const reviewNotBefore = latestReviewResetTime(
    evidence.statuses,
    pullNumber,
    baseBinding,
  );
  const boundary = activeReviewBoundary(
    latestReviewRequest(evidence.comments, sourceHeadSha),
    reviewNotBefore,
    latestReviewEpochChange(evidence.events),
  );
  const recoveredRunBoundRequest = latestRunBoundReviewRequestKey(
    evidence.statuses,
    pullNumber,
    baseBinding,
    boundary,
  );
  const runBoundRequest = runBoundRequestBelongsToBoundary(
      recoveredRunBoundRequest,
      boundary,
    )
    ? recoveredRunBoundRequest
    : undefined;
  const liveReview = await findAutomatedReview(
    evidence,
    sourceHeadSha,
    (ref) => resolveCommitRef(github, common, ref),
    (login) =>
      isCurrentlyTrustedHuman(github, {
        ...common,
        login,
        pullAuthor: pull?.data?.user?.login,
      }),
    reviewNotBefore,
    runBoundRequest !== undefined,
  );
  if (!liveReview) {
    throw new Error("Pull request does not have current review evidence");
  }
}

function requireTrustedReviewGate(statuses, pullNumber, baseBinding) {
  const status = latestReviewGateStatusForPull(statuses, pullNumber);
  if (!trustedReviewGateReviewer(status, pullNumber, baseBinding)) {
    throw new Error(
      "Pull request head does not have a current trusted review gate",
    );
  }
}

async function requireUnchangedSourcePull({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseBinding,
}) {
  const current = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  if (
    current?.data?.state !== "open" ||
    current?.data?.head?.sha?.toLowerCase() !== sourceHeadSha.toLowerCase()
  ) {
    throw new Error(
      "Pull request head changed while propagating review evidence",
    );
  }
  if (pullRequestBaseBinding(current?.data) !== baseBinding) {
    throw new Error(
      "Pull request base changed while propagating review evidence",
    );
  }
  return current;
}

async function latestTrustedReviewGateStatus({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseBinding,
  current,
}) {
  const latestStatuses = await collectAll(
    github,
    github.rest.repos.listCommitStatusesForRef,
    { owner, repo, ref: sourceHeadSha },
    "latest source review statuses",
  );
  const status = latestReviewGateStatusForPull(latestStatuses, pullNumber);
  const reviewer = trustedReviewGateReviewer(status, pullNumber, baseBinding);
  if (!reviewer) {
    throw new Error(
      "Pull request review gate changed while propagating review evidence",
    );
  }
  if (
    reviewer !== CODEX_LOGIN &&
    !await isCurrentlyTrustedHuman(github, {
      owner,
      repo,
      login: reviewer,
      pullAuthor: current?.data?.user?.login,
    })
  ) {
    throw new Error(
      "Human reviewer is no longer trusted for merge queue reuse",
    );
  }
  return status;
}

async function publishSuccessfulMergeGroupReviewStatus({
  github,
  owner,
  repo,
  pullNumber,
  mergeGroupSha,
  currentReviewStatus,
  pullUrl,
}) {
  const description = `Reused exact-head review for PR #${pullNumber}`;
  await github.rest.repos.createCommitStatus({
    owner,
    repo,
    sha: mergeGroupSha,
    state: "success",
    context: AUTOMATED_REVIEW_STATUS_CONTEXT,
    description,
    target_url: typeof currentReviewStatus.target_url === "string"
      ? currentReviewStatus.target_url
      : pullUrl,
  });
  return {
    state: "success",
    description,
    failure: undefined,
    published: true,
  };
}

async function publishVerifiedMergeGroupReviewStatus({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseHeadSha,
  mergeGroupSha,
  pullUrlRef,
}) {
  const pull = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  if (
    pull?.data?.state !== "open" ||
    pull?.data?.head?.sha?.toLowerCase() !== sourceHeadSha.toLowerCase()
  ) {
    throw new Error("Merge queue pull request changed from its queued head");
  }
  const baseBinding = pullRequestBaseBinding(pull?.data);
  pullUrlRef.value = pull.data.html_url ?? pullUrlRef.value;
  const common = { owner, repo };
  const evidence = await readMergeGroupSourceEvidence({
    github,
    common,
    pullNumber,
    sourceHeadSha,
  });
  await requireCurrentAutomatedReview({
    github,
    common,
    evidence,
    sourceHeadSha,
    pull,
    pullNumber,
    baseBinding,
  });
  requireTrustedReviewGate(evidence.statuses, pullNumber, baseBinding);
  const current = await requireUnchangedSourcePull({
    github,
    owner,
    repo,
    pullNumber,
    sourceHeadSha,
    baseBinding,
  });
  const currentReviewStatus = await latestTrustedReviewGateStatus({
    github,
    owner,
    repo,
    pullNumber,
    sourceHeadSha,
    baseBinding,
    current,
  });
  try {
    await requireActiveMergeQueueBinding({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      baseHeadSha,
      mergeGroupSha,
    });
  } catch (error) {
    return {
      state: "failure",
      description: undefined,
      failure: error instanceof Error ? error : new Error(String(error)),
      published: false,
    };
  }
  return publishSuccessfulMergeGroupReviewStatus({
    github,
    owner,
    repo,
    pullNumber,
    mergeGroupSha,
    currentReviewStatus,
    pullUrl: pullUrlRef.value,
  });
}

/** Reuse a successful exact-head review for a synthetic merge queue commit. */
export async function publishMergeGroupReviewStatus({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseHeadSha,
  mergeGroupSha,
}) {
  const pullUrlRef = {
    value: `https://github.com/${owner}/${repo}/pull/${pullNumber}`,
  };
  try {
    assertMergeGroupInputs({
      pullNumber,
      sourceHeadSha,
      baseHeadSha,
      mergeGroupSha,
    });
    await requireActiveMergeQueueBinding({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      baseHeadSha,
      mergeGroupSha,
    });
  } catch (error) {
    return {
      state: "failure",
      description: undefined,
      failure: error instanceof Error ? error : new Error(String(error)),
      published: false,
    };
  }

  try {
    return await publishVerifiedMergeGroupReviewStatus({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      baseHeadSha,
      mergeGroupSha,
      pullUrlRef,
    });
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    await github.rest.repos.createCommitStatus({
      owner,
      repo,
      sha: mergeGroupSha,
      state: "failure",
      context: AUTOMATED_REVIEW_STATUS_CONTEXT,
      description: "Could not reuse an exact-head review",
      target_url: pullUrlRef.value,
    });
    return {
      state: "failure",
      description: undefined,
      failure,
      published: true,
    };
  }
}

async function reconcileMergeQueueTarget({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  target,
}) {
  const result = await publishMergeGroupReviewStatus({
    github,
    owner,
    repo,
    pullNumber,
    sourceHeadSha,
    baseHeadSha: target.baseHeadSha,
    mergeGroupSha: target.mergeGroupSha,
  });
  if (result.state !== "failure" || result.published === true) {
    return { result };
  }
  // No replacement status reached this synthetic commit, so any prior
  // success it carries would keep satisfying the queue's required check.
  // Skip only when the exact queue ref demonstrably no longer targets the
  // commit (a confirmed identity change); an operational lookup failure must
  // fail reconciliation so its independent invalidation path takes over.
  const liveTarget = await resolveQueueRefTarget(
    github,
    { owner, repo },
    target.ref,
  );
  if (liveTarget?.toLowerCase() !== target.key) return {};
  return {
    unpublished: result.failure ??
      new Error("Merge queue review status was not replaced"),
  };
}

/** Reconcile copied review proof on every active queue ref for one source. */
export async function reconcileActiveMergeGroupReviewStatuses({
  github,
  owner,
  repo,
  pullNumber,
  sourceHeadSha,
  baseRef,
}) {
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) {
    throw new Error("Merge queue pull request number is invalid");
  }
  if (!FULL_SHA.test(sourceHeadSha)) {
    throw new Error("Merge queue source commit is malformed");
  }
  if (
    typeof baseRef !== "string" || baseRef.length === 0 ||
    baseRef.length > 1024 || baseRef.includes("\0")
  ) {
    throw new Error("Merge queue base ref is invalid");
  }
  const refs = await collectAll(
    github,
    github.rest.git.listMatchingRefs,
    {
      owner,
      repo,
      ref: `heads/gh-readonly-queue/${baseRef}/pr-${pullNumber}-`,
    },
    "merge queue refs",
  );
  const results = [];
  const seen = new Set();
  const unpublished = [];
  for (const queueRef of refs) {
    const target = mergeQueueTarget(queueRef, pullNumber);
    if (!target || seen.has(target.key)) continue;
    seen.add(target.key);
    const outcome = await reconcileMergeQueueTarget({
      github,
      owner,
      repo,
      pullNumber,
      sourceHeadSha,
      target,
    });
    if (outcome.unpublished) unpublished.push(outcome.unpublished);
    if (outcome.result) results.push(outcome.result);
  }
  if (unpublished.length > 0) {
    throw new Error(
      `Review proof was not replaced on ${unpublished.length} active merge ` +
        `queue commit(s): ${
          unpublished.map((error) => error.message).join("; ")
        }`,
    );
  }
  return results;
}

function requireAutomatedReviewRequestInputs(headSha, requestKey) {
  if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) {
    throw new TypeError(
      "Refusing to request an automated review of a malformed head commit",
    );
  }
  if (
    requestKey !== undefined &&
    (typeof requestKey !== "string" || !REQUEST_KEY.test(requestKey))
  ) {
    throw new TypeError("Refusing to use a malformed review request key");
  }
}

function resolveAutomatedReviewRequestEpochKey(
  events,
  requestKey,
  reviewEpochNotBefore,
  reviewEpochNotAfter,
  reviewEpochRunKey,
) {
  if (REVIEW_REQUEST_EVENT_KINDS.has(requestKey)) {
    return durableReviewRequestKey(
      events,
      requestKey,
      reviewEpochNotBefore,
      reviewEpochRunKey,
    );
  }
  const runBoundEpoch = parseRunBoundReviewRequestKey(requestKey);
  if (runBoundEpoch) {
    const notAfter = Date.parse(reviewEpochNotAfter ?? "");
    if (!Number.isFinite(notAfter) || notAfter !== runBoundEpoch.epochTime) {
      throw new TypeError("Run-bound review epoch timestamp is malformed");
    }
    const latestEpoch = latestReviewEpochChange(events);
    return latestEpoch?.time === notAfter &&
        latestEpoch.kind === runBoundEpoch.eventKind &&
        latestEpoch.id === runBoundEpoch.eventId
      ? requestKey
      : undefined;
  }
  const concreteEpoch = typeof requestKey === "string"
    ? /^(base|ready|reopen)-([1-9]\d*)$/.exec(requestKey)
    : null;
  if (!concreteEpoch) {
    throw new TypeError("Concrete review epoch key is malformed");
  }
  return durableReviewRequestKey(events, concreteEpoch[1]);
}

function automatedReviewRequestIneligibility(response, headSha) {
  const currentHeadSha = response?.data?.head?.sha;
  if (
    typeof currentHeadSha !== "string" ||
    !FULL_SHA.test(currentHeadSha)
  ) {
    throw new Error("Could not verify the current pull request head commit");
  }
  if (currentHeadSha.toLowerCase() !== headSha.toLowerCase()) {
    return "stale-head";
  }
  if (response?.data?.state !== "open" || response?.data?.draft !== false) {
    return "ineligible-pull";
  }
  return undefined;
}

function pullSnapshotAdvanced(snapshotUpdatedAt, response) {
  if (typeof snapshotUpdatedAt !== "string") return false;
  const snapshot = Date.parse(snapshotUpdatedAt);
  const current = Date.parse(response?.data?.updated_at ?? "");
  if (!Number.isFinite(snapshot) || !Number.isFinite(current)) {
    throw new TypeError("Could not verify the pull request lifecycle snapshot");
  }
  return current > snapshot;
}

async function pullSnapshotHasNewLifecycle({
  github,
  owner,
  repo,
  pullNumber,
  snapshotUpdatedAt,
  refreshed,
  events,
}) {
  if (!pullSnapshotAdvanced(snapshotUpdatedAt, refreshed)) return false;
  const finalEvents = await collectAll(
    github,
    github.rest.issues.listEvents,
    { owner, repo, issue_number: pullNumber },
    "final snapshot review events",
  );
  return !sameReviewEpoch(
    latestReviewEpochChange(events),
    latestReviewEpochChange(finalEvents),
  );
}

async function revalidateAutomatedReviewRequest({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  requestKey,
  effectiveRequestKey,
  reviewEpochNotBefore,
  reviewEpochNotAfter,
  reviewEpochRunKey,
  validateRequestEpoch,
  pullSnapshotUpdatedAt,
  marker,
}) {
  const common = { owner, repo };
  const {
    reviews,
    comments,
    reactions,
    events,
    statuses,
    timeline,
    reviewThreads,
  } = await collectAutomatedReviewEvidence(
    github,
    common,
    pullNumber,
    headSha,
    "final request ",
  );
  if (validateRequestEpoch) {
    const currentKey = resolveAutomatedReviewRequestEpochKey(
      events,
      requestKey,
      reviewEpochNotBefore,
      reviewEpochNotAfter,
      reviewEpochRunKey,
    );
    if (currentKey !== effectiveRequestKey) {
      return { requested: false, marker, reason: "stale-epoch" };
    }
  }
  const refreshed = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  const ineligibility = automatedReviewRequestIneligibility(refreshed, headSha);
  if (ineligibility) {
    return { requested: false, marker, reason: ineligibility };
  }
  if (
    await pullSnapshotHasNewLifecycle({
      github,
      owner,
      repo,
      pullNumber,
      snapshotUpdatedAt: pullSnapshotUpdatedAt,
      refreshed,
      events,
    })
  ) return { requested: false, marker, reason: "stale-epoch" };
  if (hasReviewRequest(comments, headSha, effectiveRequestKey)) {
    return { requested: false, marker };
  }
  const baseBinding = pullRequestBaseBinding(refreshed?.data);
  const review = await findAutomatedReview(
    { reviews, comments, reactions, events, timeline, reviewThreads },
    headSha,
    (ref) => resolveCommitRef(github, common, ref),
    (login) =>
      isCurrentlyTrustedHuman(github, {
        ...common,
        login,
        pullAuthor: refreshed?.data?.user?.login,
      }),
    latestReviewResetTime(statuses, pullNumber, baseBinding),
    parseRunBoundReviewRequestKey(effectiveRequestKey) !== undefined,
  );
  return review ? { requested: false, marker, reason: "reviewed" } : undefined;
}

/**
 * Ask Codex to review the current head commit, at most once per commit.
 *
 * The Codex connector reviews a pull request when it opens or leaves draft,
 * but a push to an open pull request does not trigger a new review. Posting
 * the literal "@codex review" comment is how a new review is requested. The
 * marker comment keeps the request idempotent: a rerun for the same head
 * finds the marker in an existing comment and does not post again, while a
 * new head carries a new marker and gets its own request.
 *
 * Only marker comments authored by the workflow itself count. A pull request
 * participant can paste the marker text into their own comment, and letting
 * that suppress the request would let anyone silence the review nudge for a
 * head commit.
 *
 * Immediately before posting, re-fetch the pull request and require it to
 * remain open and non-draft with a current head that matches the event head.
 * That prevents a queued run from consuming review quota after the pull
 * request becomes ineligible or marking an old SHA while its unqualified
 * request targets a newer current head.
 */
export async function requestAutomatedReview({
  github,
  owner,
  repo,
  pullNumber,
  headSha,
  requestKey = /** @type {string | undefined} */ (undefined),
  reviewEpochNotBefore = /** @type {string | undefined} */ (undefined),
  reviewEpochNotAfter = /** @type {string | undefined} */ (undefined),
  reviewEpochRunKey = /** @type {string | undefined} */ (undefined),
  validateRequestEpoch = false,
  revalidateReviewEvidence = false,
}) {
  // The comment body must stay a fixed instruction plus a verified commit
  // SHA. Never interpolate pull request controlled content here: this runs
  // with pull_request_target authority.
  requireAutomatedReviewRequestInputs(headSha, requestKey);
  let effectiveRequestKey = requestKey;
  const sentinelEpoch = REVIEW_REQUEST_EVENT_KINDS.has(requestKey);
  const shouldValidateRequestEpoch = sentinelEpoch || validateRequestEpoch;
  if (shouldValidateRequestEpoch) {
    const events = await collectAll(
      github,
      github.rest.issues.listEvents,
      { owner, repo, issue_number: pullNumber },
      "review epoch events",
    );
    effectiveRequestKey = resolveAutomatedReviewRequestEpochKey(
      events,
      requestKey,
      reviewEpochNotBefore,
      reviewEpochNotAfter,
      reviewEpochRunKey,
    );
    if (effectiveRequestKey === undefined) {
      return { requested: false, reason: "stale-epoch" };
    }
  }
  const marker = `<!-- automated-review-request: ${headSha.toLowerCase()}${
    effectiveRequestKey === undefined ? "" : ` ${effectiveRequestKey}`
  } -->`;
  const comments = await collectAll(
    github,
    github.rest.issues.listComments,
    { owner, repo, issue_number: pullNumber },
    "request comments",
  );
  const alreadyRequested = hasReviewRequest(
    comments,
    headSha,
    effectiveRequestKey,
  );
  if (alreadyRequested) {
    return { requested: false, marker };
  }
  const response = await github.rest.pulls.get({
    owner,
    repo,
    pull_number: pullNumber,
  });
  const ineligibility = automatedReviewRequestIneligibility(response, headSha);
  if (ineligibility) {
    return { requested: false, marker, reason: ineligibility };
  }
  if (shouldValidateRequestEpoch) {
    const events = await collectAll(
      github,
      github.rest.issues.listEvents,
      { owner, repo, issue_number: pullNumber },
      "final review epoch events",
    );
    const currentKey = resolveAutomatedReviewRequestEpochKey(
      events,
      requestKey,
      reviewEpochNotBefore,
      reviewEpochNotAfter,
      reviewEpochRunKey,
    );
    if (currentKey !== effectiveRequestKey) {
      return { requested: false, marker, reason: "stale-epoch" };
    }
  }
  if (revalidateReviewEvidence) {
    const result = await revalidateAutomatedReviewRequest({
      github,
      owner,
      repo,
      pullNumber,
      headSha,
      requestKey,
      effectiveRequestKey,
      reviewEpochNotBefore,
      reviewEpochNotAfter,
      reviewEpochRunKey,
      validateRequestEpoch: shouldValidateRequestEpoch,
      pullSnapshotUpdatedAt: response?.data?.updated_at,
      marker,
    });
    if (result) return result;
  }
  await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body: `${marker}\n@codex review`,
  });
  return { requested: true, marker };
}

const QUOTA_RECOVERY_PULLS = `
  query QuotaRecoveryPulls($owner: String!, $repo: String!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(states: OPEN, first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          number isDraft headRefOid
          comments(last: 30) {
            nodes {
              fullDatabaseId body createdAt isMinimized lastEditedAt
              author { __typename login ... on Bot { databaseId } }
            }
          }
        }
      }
    }
  }`;

// This listing is only a shortlist. Re-read the complete history for each
// candidate, including retries or a rewritten summary outside the last page.
function quotaCandidate(pull, completedAt) {
  const head = pull?.headRefOid;
  if (
    pull?.isDraft !== false || !Number.isSafeInteger(pull.number) ||
    pull.number < 1 || !FULL_SHA.test(head ?? "")
  ) return;
  const retry = `<!-- automated-review-retry: ${head} -->\n@codex review`;
  const comments = pull.comments?.nodes ?? [];
  if (
    comments.some((comment) =>
      isPinnedGraphqlBot(comment?.author, GITHUB_ACTIONS_LOGIN) &&
      comment.body === retry
    )
  ) return;
  const index = comments.findLastIndex((comment) =>
    isPinnedGraphqlBot(comment?.author, CODEX_LOGIN) &&
    isCodeReviewQuotaNotice(comment.body)
  );
  if (index < 0) return;
  const refusal = comments[index];
  const refusedAt = Date.parse(refusal.createdAt);
  if (
    refusal.isMinimized !== false || refusal.lastEditedAt !== null ||
    !Number.isFinite(refusedAt) || refusedAt >= completedAt ||
    comments.slice(index + 1).some((comment) =>
      !isPinnedGraphqlBot(comment?.author, CODEX_LOGIN) &&
      /@codex\b/i.test(comment?.body)
    )
  ) return;
  return { number: pull.number, head, retry, refusal };
}

function quotaReplyKind(comment, head, afterRequest) {
  if (!isPinnedBot(comment?.user, CODEX_LOGIN)) {
    return afterRequest && /@codex\b/i.test(comment?.body) ? "block" : "ignore";
  }
  // Codex updates its summary in place, even when it predates the request.
  const code = codexSummaryCodeState(comment.body);
  if (code?.commit_sha === head) return code.status === "failed" ? "ignore" : "block";
  if (afterRequest) {
    if (CODEX_SECURITY_REVIEW_USAGE_LIMIT.test(comment.body?.trim())) return "ignore";
    return isCodeReviewQuotaNotice(comment.body) ? "refusal" : "block";
  }
  const ref = CODEX_REVIEWED_COMMIT.exec(comment.body)?.[1] ??
    parseCompletedCodexSummary(comment)?.shortRef;
  return ref && head.startsWith(ref.toLowerCase()) ? "block" : "ignore";
}

function matchesQuotaRefusal(comments, { head, retry, refusal }) {
  const publisher = (comment) => isPinnedBot(comment?.user, GITHUB_ACTIONS_LOGIN);
  if (comments.some((c) => publisher(c) && c.body === retry)) return false;
  // Start at the first request. Any later mention, including a second
  // publisher request for the same SHA, makes the refusal ambiguous.
  const index = comments.findIndex((comment) =>
    publisher(comment) &&
    REVIEW_REQUEST_MARKER.exec(comment.body)?.[1]?.toLowerCase() === head
  );
  if (index < 0 || !isProvablyUneditedComment(comments[index])) return false;
  let quota;
  for (const [i, comment] of comments.entries()) {
    const kind = quotaReplyKind(comment, head, i > index);
    if (kind === "block") return false;
    if (kind === "refusal") quota = comment;
  }
  return quota !== undefined && String(quota.id) === refusal.fullDatabaseId &&
    quota.body === refusal.body && isProvablyUneditedComment(quota);
}

async function retryQuotaCandidate(github, common, candidate) {
  const { number, head, retry } = candidate;
  const comments = await collectAll(
    github,
    github.rest.issues.listComments,
    { ...common, issue_number: number },
    "quota recovery comments",
  );
  if (!matchesQuotaRefusal(comments, candidate)) return false;
  const reviews = await collectAll(
    github,
    github.rest.pulls.listReviews,
    { ...common, pull_number: number },
    "quota recovery reviews",
  );
  if (
    reviews.some((review) => isPinnedBot(review?.user, CODEX_LOGIN) && review.commit_id === head)
  ) return false;
  const current = await github.rest.pulls.get({ ...common, pull_number: number });
  if (automatedReviewRequestIneligibility(current, head)) return false;
  await github.rest.issues.createComment({
    ...common,
    issue_number: number,
    body: retry,
  });
  return true;
}

function codexSummaryCodeState(body) {
  const lines = body?.split(/\r?\n/, 2);
  if (lines?.[0] !== CODEX_REVIEW_SUMMARY_MARKER) return;
  const match = CODEX_REVIEW_STATE_METADATA.exec(lines[1]);
  if (!match) return;
  try {
    return JSON.parse(match[1])?.code_review;
  } catch {
    return undefined;
  }
}

async function freshCodexCompletion(github, common, pullNumber, receipt, now) {
  const fresh = (time) => time >= now - 15 * 60_000 && time <= now;
  if (receipt !== undefined) {
    const time = Date.parse(receipt?.created_at);
    if (
      !fresh(time) || !isPinnedBot(receipt?.user, CODEX_LOGIN) ||
      !Number.isSafeInteger(receipt.id) || !receipt.node_id ||
      !receipt.body?.startsWith(CODEX_REVIEW_RECEIPT_PREFIX) ||
      !isCodexCleanVerdict(receipt.body) ||
      receipt.body.match(new RegExp(CODEX_REVIEWED_COMMIT, "gi"))?.length !== 1
    ) return;
    // The event may have queued behind another completion. Verify the live
    // comment still belongs to this PR and has never been edited or hidden.
    const { node } = await github.graphql(
      `
      query QuotaRecoveryReceipt($id: ID!) {
        node(id: $id) { ... on IssueComment {
          fullDatabaseId body createdAt isMinimized lastEditedAt
          author { __typename login ... on Bot { databaseId } }
          pullRequest { number repository { nameWithOwner } }
        } }
      }`,
      { id: receipt.node_id },
    );
    if (
      isPinnedGraphqlBot(node?.author, CODEX_LOGIN) &&
      node.fullDatabaseId === String(receipt.id) && node.body === receipt.body &&
      Date.parse(node.createdAt) === time && node.isMinimized === false &&
      node.lastEditedAt === null && node.pullRequest?.number === pullNumber &&
      node.pullRequest.repository?.nameWithOwner === `${common.owner}/${common.repo}`
    ) return time;
    return;
  }
  // Review wakeups also run for human submissions and dismissals.
  const reviews = await collectAll(
    github,
    github.rest.pulls.listReviews,
    { ...common, pull_number: pullNumber },
    "completion reviews",
  );
  let latest;
  for (const review of reviews) {
    const time = Date.parse(review?.submitted_at);
    if (
      fresh(time) && (latest === undefined || time > latest) &&
      isPinnedBot(review?.user, CODEX_LOGIN) &&
      ["APPROVED", "COMMENTED", "CHANGES_REQUESTED"].includes(review.state) &&
      FULL_SHA.test(review.commit_id ?? "")
    ) latest = time;
  }
  return latest;
}

async function recoverQuotaPage(github, common, nodes, completedAt, requested, failures) {
  for (const pull of nodes) {
    const candidate = quotaCandidate(pull, completedAt);
    if (!candidate) continue;
    try {
      if (await retryQuotaCandidate(github, common, candidate)) {
        requested.push(candidate.number);
      }
    } catch (error) {
      failures.push(new Error(`Recovery failed for PR #${candidate.number}`, { cause: error }));
    }
  }
}

// A completion is a signal to try once, not proof of available quota or
// approval for a different PR. The workflow serializes these sweeps.
export async function retryQuotaRefusedReviews({
  github,
  owner,
  repo,
  pullNumber,
  now = Date.now(),
  receipt = /** @type {Record<string, unknown> | undefined} */ (undefined),
}) {
  const common = { owner, repo };
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) return [];
  const completedAt = await freshCodexCompletion(github, common, pullNumber, receipt, now);
  if (completedAt === undefined) return [];
  const requested = [];
  const failures = [];
  let after = null;
  do {
    const response = await github.graphql(QUOTA_RECOVERY_PULLS, {
      ...common,
      after,
    });
    const { nodes, cursor } = openPullRequestPage(response);
    await recoverQuotaPage(github, common, nodes, completedAt, requested, failures);
    if (cursor === after) throw new Error("Invalid recovery cursor");
    after = cursor;
  } while (after);
  if (failures.length) {
    throw new AggregateError(failures, "Could not recover all quota-refused reviews");
  }
  return requested;
}
