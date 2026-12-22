import type { ChatSystemMessage } from "#veryfront/chat/types.ts";
import { getHostBootEnv } from "#veryfront/platform/compat/process/env.ts";

/** Deployment setting that names the public origin serving the Veryfront docs. */
export const VERYFRONT_DOCS_ORIGIN_ENV = "VERYFRONT_DOCS_ORIGIN";
/** Docs origin used when the deployment does not set one. */
export const DEFAULT_VERYFRONT_DOCS_ORIGIN = "https://veryfront.com";
/** Exact token that hosted agent instructions use in place of the docs origin. */
export const VERYFRONT_DOCS_ORIGIN_TOKEN = "{{veryfront_docs_origin}}";

const apply = Reflect.apply;
const stringReplaceAll = String.prototype.replaceAll;
const stringIncludes = String.prototype.includes;

/**
 * Parse a docs origin. Unset or blank means the production default. Anything
 * other than a bare `https://host[:port]` origin throws, so a bad deployment
 * value fails at startup instead of reaching the model.
 */
export function parseVeryfrontDocsOrigin(value: string | undefined): string {
  if (value === undefined || value.trim() === "") return DEFAULT_VERYFRONT_DOCS_ORIGIN;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${VERYFRONT_DOCS_ORIGIN_ENV} must be an https origin`);
  }
  if (url.protocol !== "https:" || url.origin !== value) {
    throw new TypeError(
      `${VERYFRONT_DOCS_ORIGIN_ENV} must be an https origin without path, query or trailing slash`,
    );
  }
  return url.origin;
}

let resolved: { raw: string | undefined; origin: string } | undefined;

/** The docs origin of this deployment, read from the host environment captured at boot. */
export function resolveVeryfrontDocsOrigin(): string {
  const raw = getHostBootEnv(VERYFRONT_DOCS_ORIGIN_ENV);
  if (resolved === undefined || resolved.raw !== raw) {
    resolved = { raw, origin: parseVeryfrontDocsOrigin(raw) };
  }
  return resolved.origin;
}

function renderText(text: string, origin: string): string {
  return apply(stringIncludes, text, [VERYFRONT_DOCS_ORIGIN_TOKEN])
    ? apply(stringReplaceAll, text, [VERYFRONT_DOCS_ORIGIN_TOKEN, origin])
    : text;
}

/** Replace the docs origin token in hosted agent instructions. */
export function renderVeryfrontDocsOrigin(
  instructions: string,
  origin?: string,
): string;
export function renderVeryfrontDocsOrigin(
  instructions: readonly ChatSystemMessage[],
  origin?: string,
): ChatSystemMessage[];
export function renderVeryfrontDocsOrigin(
  instructions: string | readonly ChatSystemMessage[],
  origin?: string,
): string | ChatSystemMessage[];
export function renderVeryfrontDocsOrigin(
  instructions: string | readonly ChatSystemMessage[],
  origin: string = resolveVeryfrontDocsOrigin(),
): string | ChatSystemMessage[] {
  if (typeof instructions === "string") return renderText(instructions, origin);
  return instructions.map((message) => ({
    ...message,
    content: renderText(message.content, origin),
  }));
}
