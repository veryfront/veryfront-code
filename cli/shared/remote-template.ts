/**
 * Project templates that live outside the CLI: curated Veryfront templates
 * and public GitHub repositories.
 *
 * `veryfront init --template <spec>` resolves a bundled starter first. When no
 * starter matches, this module turns the spec into a public GitHub repository
 * (directly for `<owner>/<repo>`, or through the Veryfront template catalog for
 * a slug), downloads that repository's tarball and returns its files. No
 * credential is sent anywhere: the catalog list and the GitHub tarball are both
 * public reads.
 *
 * @module
 */

import {
  INVALID_ARGUMENT,
  NETWORK_ERROR,
  TEMPLATE_NOT_FOUND,
  VeryfrontError,
} from "veryfront/internal/errors";
import {
  createVeryfrontApiOriginBoundOutboundFetch,
  guardedOutboundFetch,
} from "#cli/outbound-fetch";
import { getApiUrl, resolveRestApiBaseUrl } from "./constants.ts";

/** A public GitHub repository a template is downloaded from. */
export interface GitHubRepository {
  owner: string;
  repo: string;
}

/** One file of a downloaded template, as raw bytes. */
export interface RemoteTemplateFile {
  path: string;
  content: Uint8Array;
  /** Set when the archive marks the file executable. */
  executable?: boolean;
}

/** A template downloaded from a public GitHub repository. */
export interface RemoteTemplate {
  kind: "remote";
  /** The `--template` value the template was resolved from. */
  spec: string;
  /** `<owner>/<repo>` the files came from. */
  repository: string;
  files: RemoteTemplateFile[];
  /** Links in the archive that were not written. */
  skippedLinks: string[];
  /** Integrations the template's agents call, from `integration__tool` names. */
  integrations: string[];
}

export interface RemoteTemplateDependencies {
  /** Transport for the public Veryfront template catalog. */
  catalogFetch?: typeof fetch;
  /** Transport for the GitHub tarball download. */
  githubFetch?: typeof fetch;
  /** Veryfront API base URL. Defaults to the CLI's configured API URL. */
  apiUrl?: string;
  /** Starter names, listed when a slug matches nothing. */
  starterNames?: readonly string[];
}

/** Largest compressed archive the CLI downloads. */
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
/** Largest total size of the extracted files. */
export const MAX_EXTRACTED_BYTES = 200 * 1024 * 1024;
/** Most files a template may contain. */
export const MAX_TEMPLATE_FILES = 10_000;

const DOWNLOAD_TIMEOUT_MS = 60_000;
const CATALOG_TIMEOUT_MS = 15_000;

// GitHub's own rules: owners are alphanumeric with single hyphens, repositories
// also allow dots and underscores. `.` and `..` are never valid repositories.
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;

function toRepository(owner: string, repo: string): GitHubRepository | null {
  const name = repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  if (!GITHUB_OWNER.test(owner) || !GITHUB_REPO.test(name)) return null;
  if (name === "." || name === "..") return null;
  return { owner, repo: name };
}

/**
 * Parse `<owner>/<repo>` or `https://github.com/<owner>/<repo>[.git]`.
 * Anything else, including other hosts, returns `null`.
 */
export function parseGitHubRepository(spec: string): GitHubRepository | null {
  const value = spec.trim();
  if (value.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.hostname !== "github.com" || url.username || url.password || url.port) return null;
    if (url.search || url.hash) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    return parts.length === 2 ? toRepository(parts[0]!, parts[1]!) : null;
  }
  const parts = value.split("/");
  return parts.length === 2 ? toRepository(parts[0]!, parts[1]!) : null;
}

function describeFailure(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "the request timed out";
  }
  return error instanceof Error ? error.message : String(error);
}

interface CatalogEntry {
  slug: string;
  coming_soon?: boolean;
  repo_url?: string | null;
}

async function fetchCatalog(
  slug: string,
  dependencies: RemoteTemplateDependencies,
): Promise<CatalogEntry[]> {
  const apiBase = resolveRestApiBaseUrl(dependencies.apiUrl ?? getApiUrl(), false);
  // The curated catalog is small: one page holds all of it, and the full list
  // is what an unknown slug's error message offers instead.
  const url = `${apiBase}/project-templates?limit=100`;
  const transport = dependencies.catalogFetch ??
    createVeryfrontApiOriginBoundOutboundFetch(apiBase);

  let response: Response;
  try {
    response = await transport(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
  } catch (error) {
    throw NETWORK_ERROR.create({
      detail: `Could not reach the Veryfront template catalog at ${apiBase} to look up "${slug}" ` +
        `(${describeFailure(error)}). Check your connection, or use --template <owner>/<repo>.`,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw NETWORK_ERROR.create({
      detail: `The Veryfront template catalog returned HTTP ${response.status} for "${slug}". ` +
        `Retry later, or use --template <owner>/<repo>.`,
    });
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw NETWORK_ERROR.create({
      detail: `The Veryfront template catalog returned a response the CLI cannot read.`,
    });
  }
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) {
    throw NETWORK_ERROR.create({
      detail: `The Veryfront template catalog returned a response the CLI cannot read.`,
    });
  }
  return data.filter((entry): entry is CatalogEntry =>
    typeof entry === "object" && entry !== null && typeof entry.slug === "string"
  );
}

/**
 * Resolve a `--template` value that is not a bundled starter to a public
 * GitHub repository.
 */
export async function resolveTemplateRepository(
  spec: string,
  dependencies: RemoteTemplateDependencies = {},
): Promise<GitHubRepository> {
  const direct = parseGitHubRepository(spec);
  if (direct) return direct;
  if (spec.includes("/")) {
    throw INVALID_ARGUMENT.create({
      detail: `"${spec}" is not a GitHub repository. Use --template <owner>/<repo>.`,
    });
  }

  const entries = await fetchCatalog(spec, dependencies);
  const entry = entries.find((candidate) => candidate.slug === spec);
  if (!entry) {
    const starters = dependencies.starterNames ?? [];
    const curated = entries.filter((candidate) => !candidate.coming_soon).map((c) => c.slug);
    const available = [...starters, ...curated.filter((slug) => !starters.includes(slug))];
    throw TEMPLATE_NOT_FOUND.create({
      detail: `Unknown template "${spec}". Available templates: ${available.join(", ")}. ` +
        `You can also use --template <owner>/<repo> for a public GitHub repository.`,
    });
  }
  if (entry.coming_soon) {
    throw TEMPLATE_NOT_FOUND.create({
      detail: `Template "${spec}" is not available yet.`,
    });
  }

  const repository = typeof entry.repo_url === "string"
    ? parseGitHubRepository(entry.repo_url)
    : null;
  if (!repository) {
    throw TEMPLATE_NOT_FOUND.create({
      detail: `Template "${spec}" does not publish a public GitHub repository yet. ` +
        `Use --template <owner>/<repo> with its repository instead.`,
    });
  }
  return repository;
}

/** Read a response body into memory, refusing more than `limit` bytes. */
async function readLimited(response: Response, limit: number, what: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge(what, limit);
  }
  if (!response.body) return new Uint8Array();
  return await readStreamLimited(response.body, limit, what);
}

async function readStreamLimited(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  what: string,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw tooLarge(what, limit);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function tooLarge(what: string, limit: number): Error {
  return INVALID_ARGUMENT.create({
    detail: `The template ${what} is larger than ${Math.round(limit / 1024 / 1024)} MB.`,
  });
}

/** Download `<owner>/<repo>` at its default branch as a gzipped tarball. */
export async function downloadRepositoryTarball(
  repository: GitHubRepository,
  dependencies: Pick<RemoteTemplateDependencies, "githubFetch"> = {},
): Promise<Uint8Array> {
  const name = `${repository.owner}/${repository.repo}`;
  const url = `https://codeload.github.com/${encodeURIComponent(repository.owner)}/${
    encodeURIComponent(repository.repo)
  }/tar.gz/HEAD`;
  const transport = dependencies.githubFetch ?? guardedOutboundFetch;

  let response: Response;
  try {
    // No credentials: the request carries only what is set here.
    response = await transport(url, {
      credentials: "omit",
      headers: { accept: "application/gzip" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    throw NETWORK_ERROR.create({
      detail: `Could not download ${name} from GitHub (${describeFailure(error)}). ` +
        `Check your connection and retry.`,
    });
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw TEMPLATE_NOT_FOUND.create({
      detail: `GitHub repository "${name}" was not found. It must exist and be public.`,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw NETWORK_ERROR.create({
      detail: `GitHub returned HTTP ${response.status} for ${name}. Retry later.`,
    });
  }
  try {
    return await readLimited(response, MAX_ARCHIVE_BYTES, "archive");
  } catch (error) {
    if (error instanceof VeryfrontError) throw error;
    throw NETWORK_ERROR.create({
      detail: `Could not download ${name} from GitHub (${describeFailure(error)}). ` +
        `Check your connection and retry.`,
    });
  }
}

// ---------------------------------------------------------------------------
// Tar extraction
// ---------------------------------------------------------------------------

const BLOCK = 512;
const decoder = new TextDecoder();

function readString(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

function readOctal(block: Uint8Array, start: number, length: number): number {
  if ((block[start]! & 0x80) !== 0) {
    throw unsafeArchive("an entry uses a size encoding the CLI does not accept");
  }
  const text = readString(block, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw unsafeArchive("an entry header is corrupt");
  return parseInt(text, 8);
}

function unsafeArchive(reason: string): Error {
  return INVALID_ARGUMENT.create({
    detail: `The template archive was refused: ${reason}.`,
  });
}

const SPACE = 0x20;
const EQUALS = 0x3d;

/**
 * The `path` of a pax extended header. Record lengths count bytes, so records
 * are split on the raw bytes and only then decoded.
 */
function parsePaxPath(records: Uint8Array): string | undefined {
  let offset = 0;
  let path: string | undefined;
  while (offset < records.length) {
    const space = records.indexOf(SPACE, offset);
    if (space === -1) break;
    const length = Number(decoder.decode(records.subarray(offset, space)));
    if (!Number.isInteger(length) || length <= space - offset) break;
    // A record is `<length> <key>=<value>\n`; the length covers all of it.
    const record = records.subarray(space + 1, offset + length - 1);
    const equals = record.indexOf(EQUALS);
    if (equals !== -1 && decoder.decode(record.subarray(0, equals)) === "path") {
      path = decoder.decode(record.subarray(equals + 1));
    }
    offset += length;
  }
  return path;
}

/**
 * The path below the archive's top-level directory, or `null` for the
 * directory itself. Throws on anything that could land outside the project:
 * absolute paths, `..`, backslashes, NUL bytes, or a `.git` directory.
 */
function projectPath(entryPath: string, root: { value?: string }): string | null {
  if (entryPath.includes("\0") || entryPath.includes("\\")) {
    throw unsafeArchive(`"${entryPath}" is not a portable path`);
  }
  if (entryPath.startsWith("/")) throw unsafeArchive(`"${entryPath}" is an absolute path`);
  const segments = entryPath.split("/").filter((segment) => segment !== "");
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    throw unsafeArchive(`"${entryPath}" leaves the project directory`);
  }
  const [top, ...rest] = segments;
  if (top === undefined) return null;
  root.value ??= top;
  if (top !== root.value) throw unsafeArchive(`"${entryPath}" is outside the archive's directory`);
  if (rest.length === 0) return null;
  if (rest[0] === ".git") throw unsafeArchive(`"${entryPath}" writes into .git`);
  return rest.join("/");
}

/** Files extracted from a GitHub tarball, below its top-level directory. */
export interface ExtractedTemplate {
  files: RemoteTemplateFile[];
  skippedLinks: string[];
}

interface TarEntry {
  type: string;
  /** Path as the archive names it, before any check. */
  path: string;
  mode: number;
  data: Uint8Array;
}

async function gunzipLimited(archive: Uint8Array): Promise<Uint8Array> {
  try {
    const stream = new Blob([archive as BlobPart]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    );
    return await readStreamLimited(stream, MAX_EXTRACTED_BYTES + BLOCK * 4, "contents");
  } catch (error) {
    if (error instanceof VeryfrontError) throw error;
    throw unsafeArchive("it is not a gzipped tar archive");
  }
}

/**
 * Every member of a tar archive, with pax and GNU long names already applied
 * to the member they describe. Paths are returned unchecked.
 */
function* readTarEntries(tar: Uint8Array): Generator<TarEntry> {
  let pendingPath: string | undefined;
  let offset = 0;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) return;

    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + BLOCK;
    if (dataStart + size > tar.length) throw unsafeArchive("it is truncated");
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x") pendingPath = parsePaxPath(data);
    else if (type === "L") pendingPath = readString(data, 0, data.length);
    // Global pax headers and GNU long link names carry nothing a file needs.
    else if (type !== "g" && type !== "K") {
      const prefix = readString(header, 345, 155);
      const name = readString(header, 0, 100);
      const path = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
      pendingPath = undefined;
      yield { type, path, mode: readOctal(header, 100, 8), data };
    }
  }
}

const REGULAR_FILE_TYPES = new Set(["0", "\0", "7"]);
const LINK_TYPES = new Set(["1", "2"]);
const DIRECTORY_TYPE = "5";

/** A file and a directory cannot share a path: `app/page.tsx` cannot go below a file `app`. */
function assertNoFileBelowFile(paths: ReadonlySet<string>): void {
  for (const path of paths) {
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      if (paths.has(segments.slice(0, depth).join("/"))) {
        throw unsafeArchive(`"${path}" is below a file`);
      }
    }
  }
}

/**
 * Extract a gzipped tarball as GitHub serves it. Regular files are returned
 * relative to the archive's single top-level directory. Symlinks and hard
 * links are never written, so nothing can point outside the project; they are
 * reported in `skippedLinks`. Any path that would escape the project rejects
 * the whole archive.
 */
export async function extractTemplateTarball(archive: Uint8Array): Promise<ExtractedTemplate> {
  const tar = await gunzipLimited(archive);
  const files: RemoteTemplateFile[] = [];
  const skippedLinks: string[] = [];
  const seen = new Set<string>();
  const root: { value?: string } = {};
  let extracted = 0;

  for (const entry of readTarEntries(tar)) {
    const path = projectPath(entry.path, root);
    if (path === null || entry.type === DIRECTORY_TYPE) continue;
    if (LINK_TYPES.has(entry.type)) {
      skippedLinks.push(path);
      continue;
    }
    if (!REGULAR_FILE_TYPES.has(entry.type)) {
      throw unsafeArchive(`"${path}" is not a regular file`);
    }
    if (seen.has(path)) throw unsafeArchive(`"${path}" appears twice`);
    seen.add(path);
    extracted += entry.data.length;
    if (extracted > MAX_EXTRACTED_BYTES) throw tooLarge("contents", MAX_EXTRACTED_BYTES);
    if (files.length >= MAX_TEMPLATE_FILES) {
      throw unsafeArchive(`it has more than ${MAX_TEMPLATE_FILES} files`);
    }
    // Git records only one permission bit: whether a file is executable.
    const executable = (entry.mode & 0o111) !== 0;
    files.push({ path, content: entry.data.slice(), ...(executable ? { executable } : {}) });
  }

  assertNoFileBelowFile(seen);
  return { files, skippedLinks };
}

// ---------------------------------------------------------------------------
// Integrations
// ---------------------------------------------------------------------------

// Canonical integration tool names (`integration__tool_id`) as quoted strings,
// the form an agent's `tools` map uses to call a native integration.
const INTEGRATION_TOOL_NAME = /["'`]([a-z0-9][a-z0-9-]*)__[a-z0-9][a-z0-9_-]*["'`]/g;

/** Integrations the template's agents call, by `integration__tool` name. */
export function templateIntegrations(files: readonly RemoteTemplateFile[]): string[] {
  const integrations = new Set<string>();
  for (const file of files) {
    if (!/^agents\/.+\.(?:ts|tsx|js|mjs)$/.test(file.path)) continue;
    for (const match of decoder.decode(file.content).matchAll(INTEGRATION_TOOL_NAME)) {
      integrations.add(match[1]!);
    }
  }
  return [...integrations].sort((left, right) => left.localeCompare(right));
}

/**
 * Resolve, download and extract a template that is not a bundled starter.
 */
export async function loadRemoteTemplate(
  spec: string,
  dependencies: RemoteTemplateDependencies = {},
): Promise<RemoteTemplate> {
  const repository = await resolveTemplateRepository(spec, dependencies);
  const archive = await downloadRepositoryTarball(repository, dependencies);
  const { files, skippedLinks } = await extractTemplateTarball(archive);
  if (files.length === 0) {
    throw TEMPLATE_NOT_FOUND.create({
      detail: `GitHub repository "${repository.owner}/${repository.repo}" has no files.`,
    });
  }
  return {
    kind: "remote",
    spec,
    repository: `${repository.owner}/${repository.repo}`,
    files,
    skippedLinks,
    integrations: templateIntegrations(files),
  };
}
