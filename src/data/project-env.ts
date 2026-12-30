import { PROJECT_EXECUTION_UNAVAILABLE } from "#veryfront/errors";
import { getTrustedProjectEnvSnapshot } from "#veryfront/platform/compat/process/env.ts";
import {
  isProjectEnvUnavailable,
  type ProjectEnvSnapshot,
} from "#veryfront/platform/compat/process/project-env-contract.ts";

/** The project environment of page data. Throws if the request's environment is not known. */
export function requireKnownProjectEnv(): ProjectEnvSnapshot | undefined {
  const projectEnv = getTrustedProjectEnvSnapshot();
  if (!isProjectEnvUnavailable(projectEnv)) return projectEnv;
  throw PROJECT_EXECUTION_UNAVAILABLE.create({
    detail: "The project environment is unavailable",
  });
}
