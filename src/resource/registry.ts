/****
 * Resource Registry
 *
 * Project-scoped registry for MCP resources. Each project has its own
 * isolated resource namespace, preventing cross-project resource access.
 *
 * @module
 */

import type { Resource } from "./types.ts";
import { matchResourcePattern } from "./pattern.ts";
import { ScopedRegistryFacade } from "#veryfront/registry/scoped-registry-facade.ts";
import { ProjectScopedRegistryManager } from "#veryfront/registry/project-scoped-registry-manager.ts";

// deno-lint-ignore no-explicit-any -- each loader takes only the parameters its own schema validates
type RegisteredResource = Resource<any, any>;

const resourceRegistryManager = new ProjectScopedRegistryManager<RegisteredResource>("resource");

export const resourcePaths = Symbol("resourcePaths");
interface DiscoveredResource extends RegisteredResource {
  [resourcePaths]?: { declared: string | undefined; file: string };
}

function findMatch(
  resources: DiscoveredResource[],
  uri: string,
  patternOf: (resource: DiscoveredResource) => string | undefined,
) {
  for (const resource of resources) {
    const pattern = patternOf(resource);
    if (pattern === uri) {
      return { resource, params: matchResourcePattern(uri, pattern) ?? {} };
    }
  }
  for (const resource of resources) {
    const pattern = patternOf(resource);
    if (pattern === undefined) continue;
    const params = matchResourcePattern(uri, pattern);
    if (params) return { resource, params };
  }
  return undefined;
}

/** File addresses are read aliases and must never shadow a declared template. */
export function resolveMCPResource(uri: string) {
  const resources = Array.from(resourceRegistry.getAll().values()).filter(
    (resource) => resource.mcp?.enabled !== false,
  );
  return findMatch(
    resources,
    uri,
    (resource) => resource[resourcePaths] ? resource[resourcePaths].declared : resource.pattern,
  ) ?? findMatch(resources, uri, (resource) => resource[resourcePaths]?.file);
}

class ResourceRegistry extends ScopedRegistryFacade<RegisteredResource> {
  findByPattern(
    uri: string,
    include: (resource: RegisteredResource) => boolean = () => true,
  ): RegisteredResource | undefined {
    const resources = Array.from(this.getAll().values()).filter(include);
    return findMatch(resources, uri, (resource) => resource.pattern)?.resource;
  }

  private matchPattern(uri: string, pattern: string): Record<string, string> | undefined {
    return matchResourcePattern(uri, pattern);
  }

  extractParams(uri: string, pattern: string): Record<string, string> {
    return this.matchPattern(uri, pattern) ?? {};
  }

  list(): string[] {
    return this.getAllIds();
  }
}

/** Shared resource registry value. */
export const resourceRegistry = new ResourceRegistry(resourceRegistryManager);
