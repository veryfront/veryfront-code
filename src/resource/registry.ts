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

class ResourceRegistry extends ScopedRegistryFacade<RegisteredResource> {
  findByPattern(
    uri: string,
    include: (resource: RegisteredResource) => boolean = () => true,
  ): RegisteredResource | undefined {
    const resources = Array.from(this.getAll().values()).filter(include);
    for (const resource of resources) {
      if (resource.pattern === uri) return resource;
    }
    for (const resource of resources) {
      if (this.matchPattern(uri, resource.pattern)) return resource;
    }
    return undefined;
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

/** Register a resource in the current project scope. */
export function registerResource(id: string, value: RegisteredResource): void {
  resourceRegistry.register(id, value);
}

/** Return a resource from the current project scope. */
export function getResource(id: string): RegisteredResource | undefined {
  return resourceRegistry.get(id);
}

/** Return the visible resources as an ID-keyed snapshot. */
export function getAllResources(): Map<string, RegisteredResource> {
  return resourceRegistry.getAll();
}
