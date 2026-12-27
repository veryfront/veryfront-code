import { createRuntimeAgentFromMarkdownDefinition } from "../../agent/runtime/agent-markdown-adapter.ts";
import {
  parseRuntimeAgentMarkdownDefinition,
  type RuntimeAgentMarkdownDefinition,
} from "../../agent/runtime/agent-definition.ts";
import { agentRegistry, registerAgent } from "../../agent/composition/index.ts";
import { ensureError } from "#veryfront/errors";
import type { DiscoveryResult, FileDiscoveryContext } from "../types.ts";
import { DiscoveryUnavailableError } from "../types.ts";
import { recordAgentSource } from "../agent-sources.ts";
import { trackAgentPath } from "../discovery-utils.ts";
import {
  discoveryFileExists,
  listDiscoveryDirectoryEntries,
  readDiscoveryTextFile,
} from "../file-discovery.ts";
import {
  isSafePathSegment,
  registerAgentColocatedSkills,
  registerAgentColocatedTools,
  sanitizeCapabilityNamespace,
  type SkillDiscoveryTarget,
} from "../agent-scoped-capabilities.ts";

const MARKDOWN_AGENT_FILE_PATTERN = /^[A-Za-z0-9._-]+\.md$/;
const DIRECTORY_AGENT_FILENAME = "AGENT.md";
const RESERVED_TOP_LEVEL_FILENAMES = new Set(["AGENT.md", "SKILL.md"]);

type MarkdownAgentCandidate = {
  id: string;
  file: string;
  rootPath?: string;
};

function getFlatAgentCandidate(dir: string, fileName: string): MarkdownAgentCandidate | null {
  if (RESERVED_TOP_LEVEL_FILENAMES.has(fileName)) {
    return null;
  }
  if (!MARKDOWN_AGENT_FILE_PATTERN.test(fileName)) {
    return null;
  }

  const id = fileName.slice(0, -".md".length);
  // Reject `.`/`..` ids as defense-in-depth against path traversal.
  if (!isSafePathSegment(id)) {
    return null;
  }

  return {
    id,
    file: `${dir}/${fileName}`,
  };
}

async function getDirectoryAgentCandidate(
  dir: string,
  entryName: string,
  context: FileDiscoveryContext,
): Promise<MarkdownAgentCandidate | null> {
  // Reject `.`/`..` and other non-segment names before joining into a path.
  if (!isSafePathSegment(entryName)) {
    return null;
  }

  const rootPath = `${dir}/${entryName}`;
  const agentFile = `${rootPath}/${DIRECTORY_AGENT_FILENAME}`;
  if (!(await discoveryFileExists(agentFile, context))) {
    return null;
  }

  return { id: entryName, file: agentFile, rootPath };
}

/** Tracks sanitized capability namespaces to the agent that owns them. */
type CapabilityNamespaceOwners = Map<string, string>;

/** What skills-only discovery has already met in one project. */
export interface SeenMarkdownAgents {
  agentIds: Set<string>;
  namespaceOwners: CapabilityNamespaceOwners;
}

/**
 * Reserves an agent's capability namespace. Two distinct agent ids can sanitize
 * to the same provider-safe namespace (e.g. "a.b" and "a_b" -> "a_b"), which
 * would collide owned capability ids; that is reported and refused instead of
 * silently overwriting.
 */
function claimCapabilityNamespace(
  agentId: string,
  rootPath: string,
  result: SkillDiscoveryTarget,
  namespaceOwners: CapabilityNamespaceOwners,
): boolean {
  const namespace = sanitizeCapabilityNamespace(agentId);
  const existingOwner = namespaceOwners.get(namespace);
  if (existingOwner !== undefined && existingOwner !== agentId) {
    result.errors.push({
      file: rootPath,
      error: ensureError(
        `Agent "${agentId}" shares the sanitized capability namespace ` +
          `"${namespace}" with agent "${existingOwner}". Rename one to avoid ` +
          `colliding colocated tool/skill ids.`,
      ),
    });
    return false;
  }
  namespaceOwners.set(namespace, agentId);
  return true;
}

/**
 * Registers a directory agent's colocated capabilities. This is PURE
 * REGISTRATION — binding (`skills:` / `tools:` selectors) happens at
 * invocation time via the owner-aware resolvers, identically for flat and
 * directory agents.
 */
async function registerColocatedCapabilities(
  definition: RuntimeAgentMarkdownDefinition,
  rootPath: string,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  namespaceOwners: CapabilityNamespaceOwners,
): Promise<void> {
  if (!claimCapabilityNamespace(definition.id, rootPath, result, namespaceOwners)) return;

  // Skills and tools live in disjoint subtrees; register them concurrently.
  await Promise.all([
    registerAgentColocatedSkills({ agentId: definition.id, rootPath, context, result }),
    registerAgentColocatedTools({ agentId: definition.id, rootPath, context, result }),
  ]);
}

function duplicateAgentError(agentId: string): Error {
  return ensureError(
    `Duplicate agent id "${agentId}". An agent with this id was already ` +
      `discovered (e.g. both a flat "${agentId}.md" and a "${agentId}/" ` +
      `directory exist); keeping the first.`,
  );
}

async function registerMarkdownAgent(
  definition: RuntimeAgentMarkdownDefinition,
  file: string,
  rootPath: string | undefined,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  namespaceOwners: CapabilityNamespaceOwners,
): Promise<void> {
  if (result.agents.has(definition.id)) {
    result.errors.push({ file, error: duplicateAgentError(definition.id) });
    return;
  }

  if (rootPath) {
    await registerColocatedCapabilities(definition, rootPath, result, context, namespaceOwners);
  }

  const runtimeAgent = createRuntimeAgentFromMarkdownDefinition(definition);
  if (runtimeAgent.id !== definition.id) {
    agentRegistry.delete(runtimeAgent.id);
  }
  registerAgent(definition.id, runtimeAgent);
  trackAgentPath(definition.id, file);
  result.agents.set(definition.id, runtimeAgent);
  recordAgentSource(result, definition.id, file, context.baseDir ?? "");
}

async function discoverMarkdownAgentCandidate(
  candidate: MarkdownAgentCandidate,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  namespaceOwners: CapabilityNamespaceOwners,
): Promise<void> {
  try {
    const definition = parseRuntimeAgentMarkdownDefinition({
      id: candidate.id,
      content: await readDiscoveryTextFile(candidate.file, context),
    });
    await registerMarkdownAgent(
      definition,
      candidate.file,
      candidate.rootPath,
      result,
      context,
      namespaceOwners,
    );
  } catch (error) {
    if (error instanceof DiscoveryUnavailableError) throw error;
    result.errors.push({ file: candidate.file, error: ensureError(error) });
  }
}

async function* listMarkdownAgentCandidates(
  dir: string,
  context: FileDiscoveryContext,
): AsyncGenerator<MarkdownAgentCandidate> {
  const entries = (await listDiscoveryDirectoryEntries(dir, context)).sort((left, right) =>
    left.name.localeCompare(right.name)
  );
  for (const entry of entries) {
    let candidate: MarkdownAgentCandidate | null = null;
    if (entry.isDirectory) candidate = await getDirectoryAgentCandidate(dir, entry.name, context);
    else if (entry.isFile) candidate = getFlatAgentCandidate(dir, entry.name);
    if (candidate) yield candidate;
  }
}

/**
 * Discovers markdown agents from a directory.
 *
 * Supports two layouts side by side:
 * - Flat: `agents/{id}.md`
 * - Directory: `agents/{id}/AGENT.md` (+ colocated `SKILL.md` / `skills/` /
 *   `tools/`, registered with owner metadata)
 *
 * Binding is NOT decided here: both layouts pass their parsed definition to
 * the same adapter, and the owner-aware resolvers apply one rule for every
 * agent kind at invocation time.
 */
export async function discoverRuntimeAgentMarkdownDefinitions(
  dir: string,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
): Promise<void> {
  const namespaceOwners: CapabilityNamespaceOwners = new Map();
  for await (const candidate of listMarkdownAgentCandidates(dir, context)) {
    await discoverMarkdownAgentCandidate(candidate, result, context, namespaceOwners);
  }
}

/**
 * Registers only the skills colocated with a directory's markdown agents.
 *
 * Reads markdown and nothing else: colocated tools are not loaded and the
 * agents themselves are not registered. `seen` spans every agent directory of
 * the project: the first definition of an id, and the first claim of a
 * capability namespace, wins.
 */
export async function discoverRuntimeAgentMarkdownSkills(
  dir: string,
  result: SkillDiscoveryTarget,
  context: FileDiscoveryContext,
  seen: SeenMarkdownAgents,
): Promise<void> {
  for await (const { id, file, rootPath } of listMarkdownAgentCandidates(dir, context)) {
    try {
      const definition = parseRuntimeAgentMarkdownDefinition({
        id,
        content: await readDiscoveryTextFile(file, context),
      });
      if (seen.agentIds.has(definition.id)) {
        result.errors.push({ file, error: duplicateAgentError(definition.id) });
        continue;
      }
      seen.agentIds.add(definition.id);
      if (
        rootPath && claimCapabilityNamespace(definition.id, rootPath, result, seen.namespaceOwners)
      ) {
        await registerAgentColocatedSkills({ agentId: definition.id, rootPath, context, result });
      }
    } catch (error) {
      if (error instanceof DiscoveryUnavailableError) throw error;
      result.errors.push({ file, error: ensureError(error) });
    }
  }
}

/** Load only the selected file; a missing source is an error, never a directory-discovery fallback. */
export async function discoverRuntimeAgentMarkdownEntrypoint(
  file: string,
  result: DiscoveryResult,
  context: FileDiscoveryContext,
  sourcePath: string,
): Promise<void> {
  const separator = file.lastIndexOf("/");
  const dir = file.slice(0, separator);
  const name = file.slice(separator + 1);
  const directoryName = dir.slice(dir.lastIndexOf("/") + 1);
  const candidate = name === DIRECTORY_AGENT_FILENAME && isSafePathSegment(directoryName) &&
      sourcePath.split("/").length > 2
    ? { id: directoryName, file, rootPath: dir }
    : getFlatAgentCandidate(dir, name);
  if (!candidate) {
    result.errors.push({ file, error: new TypeError("Unsupported markdown agent source file") });
    return;
  }
  await discoverMarkdownAgentCandidate(candidate, result, context, new Map());
}
