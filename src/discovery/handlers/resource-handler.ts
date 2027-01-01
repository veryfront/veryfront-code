/**
 * Resource Discovery Handler
 */

import type { Resource } from "#veryfront/resource";
import { declaredResourcePattern } from "#veryfront/resource/factory.ts";
import { resourcePaths } from "#veryfront/resource/registry.ts";
import { registerResource } from "#veryfront/mcp";
import type { DiscoveryHandler } from "../types.ts";
import { filenameToId, filePathToPattern, resourceFilePath } from "../discovery-utils.ts";

type DiscoveredResource = Resource & { [resourcePaths]?: { declared: string | undefined } };

export const resourceHandler: DiscoveryHandler<Resource> = {
  typeName: "resource",
  validate: (item): item is Resource =>
    item !== null && typeof item === "object" && typeof (item as Resource).load === "function",
  getId: (_item, file, dir, exportName) => {
    const path = resourceFilePath(file, dir);
    if (!path.includes("/")) return filenameToId(file);
    const segments = path.split("/");
    if (exportName && exportName !== "default") segments[segments.length - 1] = exportName;
    return segments.join("::");
  },
  register: (id, resource, file, dir) => {
    const declared = declaredResourcePattern(resource);
    const filePattern = filePathToPattern(file, dir);
    const resourceWithMeta = {
      ...resource,
      id,
      pattern: declared ?? filePattern,
      [resourcePaths]: { declared, file: filePattern },
    };
    registerResource(id, resourceWithMeta);
    return resourceWithMeta;
  },
  isReexport: (id, item, registered) => {
    const declared = declaredResourcePattern(item);
    for (const [registeredId, resource] of registered) {
      if (resource.load === item.load) return true;
      const name = registeredId.split("::").pop() ?? registeredId;
      if (id !== name && id !== filenameToId(name)) continue;
      if (
        resource.description === item.description && resource.title === item.title &&
        (resource as DiscoveredResource)[resourcePaths]?.declared === declared
      ) return true;
    }
    return false;
  },
  getResultMap: (result) => result.resources,
};
