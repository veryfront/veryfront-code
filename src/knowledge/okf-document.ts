/** Read-only inspection of portable OKF documents and existing knowledge files. */
import { parse } from "#std/yaml/parse";
import { type OkfLifecycleWarning, readOkfLifecycle } from "./okf-lifecycle.ts";
import { okfCompanionPaths, type OkfPathOptions, okfPathResolver } from "./okf-paths.ts";

/** Immutable upstream revision used by this reader's conformance checks. */
export const OKF_SPEC_REVISION = "527e81aff55992be21507e97004286789126f88c";
/** Supported canonical OKF version. Existing documents are never migrated implicitly. */
export const OKF_SPEC_VERSION = "0.3";

const warnings: Record<OkfLifecycleWarning, string> = {
  unknown_status: "Use draft, stable or deprecated for status.",
  invalid_stale_after: "Set a valid stale_after date or timestamp. This concept counts as stale.",
  invalid_timestamp: "Use a calendar date or an RFC 3339 timestamp with an offset.",
  ignored_generated: "Include by in generated.",
  ignored_verified_event: "Include by and a valid at timestamp in each verification.",
  ignored_source: "Include a resource in each source.",
  invalid_superseded_by: "Use a non-empty path or URI for superseded_by.",
  superseded_by_without_deprecated: "Set status to deprecated when naming a replacement.",
};

/** An OKF or Veryfront error or warning for a knowledge file. */
export interface OkfDocumentDiagnostic {
  code:
    | "missing_frontmatter"
    | "invalid_frontmatter"
    | "missing_type"
    | "invalid_type"
    | "invalid_log_heading"
    | OkfLifecycleWarning;
  severity: "error" | "warning";
  rule: "okf" | "veryfront";
  message: string;
}

/** Lossless source plus decoded metadata; inspection does not serialize or edit YAML. */
export interface OkfDocumentInspection {
  path: string;
  source: string;
  body: string;
  metadata: Record<string, unknown>;
  kind: "concept" | "index" | "log";
  envelopeConforms: boolean;
  diagnostics: OkfDocumentDiagnostic[];
  /** Local asset references resolved within the bundle. */
  companionPaths: string[];
  trust?: ReturnType<typeof readOkfLifecycle>["trust"];
  lifecycle?: ReturnType<typeof readOkfLifecycle>["lifecycle"];
  sources?: ReturnType<typeof readOkfLifecycle>["sources"];
}

export function isRuntimeCapabilityError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.name === "NotCapable" &&
    /^Requires (?:read|write|env|net|run|ffi|sys) access\b/.test(error.message)
  ) {
    return true;
  }
  const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
  return isRuntimeCapabilityError(cause);
}

function getOkfDocumentKind(path: string): OkfDocumentInspection["kind"] {
  const normalizedPath = path.replaceAll("\\", "/");
  const name = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  if (name === "index.md") return "index";
  if (name === "log.md") return "log";
  return "concept";
}

function readOkfEnvelope(source: string) {
  const opening = /^---\r?\n/.exec(source);
  if (!opening) return undefined;
  const remainder = source.slice(opening[0].length);
  const closing = /(?:^|\r?\n)---(?:\r?\n|(?![\s\S]))/.exec(remainder);
  if (!closing) return undefined;
  return {
    frontMatter: remainder.slice(0, closing.index),
    body: remainder.slice(closing.index + closing[0].length),
  };
}

class InvalidOkfMetadataError extends Error {}

function decodeOkfMetadata(frontMatter: string): Record<string, unknown> {
  // JSON resolution preserves timestamp strings instead of coercing them to Date.
  const decoded: unknown = frontMatter.trim() ? parse(frontMatter, { schema: "json" }) : {};
  if (
    !decoded || typeof decoded !== "object" || Array.isArray(decoded) ||
    (Object.getPrototypeOf(decoded) !== Object.prototype && Object.getPrototypeOf(decoded) !== null)
  ) {
    throw new InvalidOkfMetadataError("Expected a YAML mapping");
  }
  try {
    JSON.stringify(decoded, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) {
        throw new InvalidOkfMetadataError("Expected finite YAML numbers");
      }
      return value;
    });
  } catch (cause) {
    throw new InvalidOkfMetadataError("Expected JSON-safe YAML metadata", { cause });
  }
  return decoded as Record<string, unknown>;
}

const LOG_DATE_HEADING = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** OKF §9: each level-two heading of a log.md is a YYYY-MM-DD date. Fenced code is skipped. */
function hasInvalidLogHeading(body: string): boolean {
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const opening = FENCE.exec(line);
    if (opening) {
      const marker = opening[1]!;
      if (fence === null) fence = marker;
      else if (
        marker.startsWith(fence[0]!) && marker.length >= fence.length &&
        /^[ \t]*$/.test(line.slice(opening[0].length))
      ) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^ {0,3}##[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line);
    if (heading && !LOG_DATE_HEADING.test(heading[1]!.trim())) return true;
  }
  return false;
}

/**
 * Inspect OKF metadata, trust, lifecycle and diagnostics without changing the source.
 *
 * Paths are bundle-relative by default. Supply bundleRoot for project paths.
 * Pass the root index's bundleVersion and the availablePaths to resolve legacy
 * references. Omit now to compare stale_after with the current time.
 */
export function inspectOkfDocument(
  path: string,
  source: string,
  options: OkfPathOptions & { now?: number } = {},
): OkfDocumentInspection {
  const normalizedPath = path.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  const bundleRoot = options.bundleRoot?.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")
    .replace(/(?<!\/)\/+$/, "").replace(/^\.$/, "") ?? "";
  const relative = bundleRoot && normalizedPath.startsWith(bundleRoot + "/")
    ? normalizedPath.slice(bundleRoot.length + 1)
    : normalizedPath;
  const hidden = relative.split("/").some((part) => part.startsWith("."));
  const kind = getOkfDocumentKind(path);
  const envelopeSource = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const framed = readOkfEnvelope(envelopeSource);
  const diagnostics: OkfDocumentDiagnostic[] = [];
  let metadata: Record<string, unknown> = {};

  function invalid(message: string) {
    diagnostics.push({ code: "invalid_frontmatter", rule: "okf", severity: "error", message });
  }
  if (framed) {
    try {
      metadata = decodeOkfMetadata(framed.frontMatter);
    } catch (error) {
      if (
        isRuntimeCapabilityError(error) ||
        !(error instanceof SyntaxError || error instanceof InvalidOkfMetadataError)
      ) throw error;
      invalid("Use one valid YAML mapping between the frontmatter delimiters.");
    }
  } else if (/^---\r?\n/.test(envelopeSource)) {
    invalid("Close the leading YAML frontmatter with a line containing ---.");
  }
  if (diagnostics.length === 0) {
    if (kind === "concept") {
      const type = Object.getOwnPropertyDescriptor(metadata, "type")?.value;
      if (!framed) {
        diagnostics.push({
          code: "missing_frontmatter",
          rule: "veryfront",
          severity: "error",
          message: "Add leading YAML frontmatter containing a non-empty type.",
        });
      } else if (type === undefined) {
        diagnostics.push({
          code: "missing_type",
          rule: "veryfront",
          severity: "error",
          message: "Add a non-empty type to the frontmatter.",
        });
      } else if (typeof type !== "string" || !type.trim()) {
        diagnostics.push({
          code: "invalid_type",
          rule: "veryfront",
          severity: "error",
          message: "Set type to a non-empty string.",
        });
      }
    } else if (framed && kind === "log") {
      invalid("Remove frontmatter from log.md.");
    } else if (framed && normalizedPath !== (bundleRoot ? bundleRoot + "/index.md" : "index.md")) {
      invalid("Only the bundle-root index.md may contain frontmatter.");
    }
  }
  const body = framed?.body ?? source;
  if (kind === "log" && hasInvalidLogHeading(framed?.body ?? envelopeSource)) {
    diagnostics.push({
      code: "invalid_log_heading",
      rule: "okf",
      severity: "error",
      message: "Use YYYY-MM-DD for each level-two heading in log.md.",
    });
  }
  if (hidden) diagnostics.length = 0;
  const resolve = okfPathResolver(normalizedPath, { ...options, bundleRoot });
  const fields = kind === "concept" && !hidden
    ? readOkfLifecycle(metadata, resolve, options.now ?? Date.now())
    : undefined;
  for (const code of fields?.warnings ?? []) {
    diagnostics.push({ code, rule: "okf", severity: "warning", message: warnings[code] });
  }
  return {
    path,
    source,
    body,
    metadata,
    kind,
    envelopeConforms: !diagnostics.some((d) => d.severity === "error"),
    diagnostics,
    companionPaths: hidden ? [] : okfCompanionPaths(metadata, resolve),
    ...(fields && { trust: fields.trust, lifecycle: fields.lifecycle, sources: fields.sources }),
  };
}
