/**
 * Resource Discovery Handler
 */

import type { Resource } from "#veryfront/resource";
import { declaredResourcePattern } from "#veryfront/resource/factory.ts";
import { resourcePaths } from "#veryfront/resource/registry.ts";
import { registerResource } from "#veryfront/mcp";
import type { DiscoveryHandler } from "../types.ts";
import { filenameToId, filePathToPattern, resourceFilePath } from "../discovery-utils.ts";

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
  isReexport: (id, registeredIds) => {
    for (const registered of registeredIds) {
      const name = registered.split("::").pop() ?? registered;
      if (id === name || id === filenameToId(name)) return true;
    }
    return false;
  },
  getResultMap: (result) => result.resources,
};
