import { decodeCompactId } from "./compact-id.ts";

const PREFIX = "vfe---";

/** The project and environment that an address names by ID. */
export interface EnvironmentAddress {
  projectId: string;
  environmentId: string;
}

/**
 * Whether a host label is reserved for environment addresses. A reserved label
 * is never a project slug, also when its IDs are malformed.
 */
export function isEnvironmentAddressLabel(label: string): boolean {
  return label.slice(0, PREFIX.length).toLowerCase() === PREFIX;
}

/**
 * Read both IDs from `vfe---{project}-{environment}`, or null when the label is
 * malformed. The IDs are only a claim: check them against the API.
 */
export function parseEnvironmentAddressLabel(label: string): EnvironmentAddress | null {
  const match = /^vfe---([a-z0-9]{25})-([a-z0-9]{25})$/i.exec(label);
  if (!match) return null;
  const projectId = decodeCompactId(match[1]!);
  const environmentId = decodeCompactId(match[2]!);
  return projectId && environmentId ? { projectId, environmentId } : null;
}
