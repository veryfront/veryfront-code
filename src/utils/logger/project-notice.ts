/**
 * Framework log lines about one project, for the operator of the server.
 *
 * They name the project and leave out every other request detail, such as the
 * URL and the user. A project worker doesn't know its project, so it hands the
 * notice to the host, which adds the project itself.
 *
 * @module utils/logger/project-notice
 */

import { getBaseLogger } from "./logger.ts";
import { getRequestContext } from "./request-context.ts";

export interface ProjectNotice {
  level: "warn" | "error";
  /** A fixed text without request values. */
  message: string;
  serviceId?: string;
}

export interface ProjectNoticeOwner {
  projectSlug?: string;
  projectId?: string;
}

/** Returns false if the notice has to be written here. */
type ProjectNoticeSink = (notice: ProjectNotice) => boolean;

const logger = getBaseLogger("VERYFRONT").component("project-notice");
let sink: ProjectNoticeSink | undefined;

/** Installed once by a project worker, before project modules load. */
export function installProjectNoticeSink(next: ProjectNoticeSink): void {
  sink = next;
}

export function writeProjectNotice(notice: ProjectNotice, owner: ProjectNoticeOwner): void {
  logger[notice.level](notice.message, {
    ...(notice.serviceId === undefined ? {} : { serviceId: notice.serviceId }),
    ...(owner.projectSlug === undefined ? {} : { project_slug: owner.projectSlug }),
    ...(owner.projectId === undefined ? {} : { project_id: owner.projectId }),
  });
}

export function reportProjectNotice(notice: ProjectNotice): void {
  if (sink?.(notice)) return;
  writeProjectNotice(notice, getRequestContext() ?? {});
}
