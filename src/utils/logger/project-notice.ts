/**
 * Framework log lines about one project, for the operator of the server.
 *
 * They name the project and leave out every other request detail, such as the
 * URL and the user. A project worker doesn't know its project, so it hands the
 * notice to the host, which adds the project and the text itself.
 *
 * @module utils/logger/project-notice
 */

import { getBaseLogger } from "./logger.ts";
import { getRequestContext } from "./request-context.ts";

/** The only lines that a worker can have written, so none can hold project text. */
const NOTICES = {
  "oauth-transaction-unmatched": {
    level: "warn",
    message: "OAuth callback transaction cookie missing or unmatched",
  },
  "oauth-user-mismatch": {
    level: "warn",
    message: "OAuth callback current user does not match the initiating user",
  },
  "oauth-user-lookup-failed": { level: "error", message: "OAuth user lookup failed" },
} as const;

export type ProjectNoticeKind = keyof typeof NOTICES;

export interface ProjectNotice {
  kind: ProjectNoticeKind;
  serviceId?: string;
}

export interface ProjectNoticeOwner {
  projectSlug?: string;
  projectId?: string;
}

/** Returns false if the notice has to be written here. */
type ProjectNoticeSink = (notice: ProjectNotice) => boolean;

const SERVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const logger = getBaseLogger("VERYFRONT").component("project-notice");
let sink: ProjectNoticeSink | undefined;

/** Reads what a worker sent. Returns undefined unless it is a known notice. */
export function parseProjectNotice(kind: unknown, serviceId: unknown): ProjectNotice | undefined {
  if (typeof kind !== "string" || !Object.hasOwn(NOTICES, kind)) return undefined;
  const known = kind as ProjectNoticeKind;
  if (serviceId === undefined) return { kind: known };
  if (typeof serviceId !== "string" || !SERVICE_ID_PATTERN.test(serviceId)) return undefined;
  return { kind: known, serviceId };
}

export function getProjectNoticeLevel(kind: ProjectNoticeKind): "warn" | "error" {
  return NOTICES[kind].level;
}

/** Installed once by a project worker, before project modules load. */
export function installProjectNoticeSink(next: ProjectNoticeSink): void {
  sink = next;
}

export function writeProjectNotice(
  { kind, serviceId }: ProjectNotice,
  { projectSlug, projectId }: ProjectNoticeOwner,
): void {
  const { level, message } = NOTICES[kind];
  logger[level](message, {
    ...(serviceId === undefined ? {} : { serviceId }),
    ...(projectSlug === undefined ? {} : { project_slug: projectSlug }),
    ...(projectId === undefined ? {} : { project_id: projectId }),
  });
}

export function reportProjectNotice(notice: ProjectNotice): void {
  if (sink?.(notice)) return;
  writeProjectNotice(notice, getRequestContext() ?? {});
}
