import type { DeploymentRoutingConvergence } from "./control-plane.ts";

export interface DeployResult {
  projectId: string;
  projectSlug: string;
  release: {
    id: string;
    name: string;
    version: string;
  };
  environment: string;
  environmentId: string;
  deploymentId: string;
  url: string;
  /**
   * What the readiness step established about {@link DeployResult.url}.
   *
   * `served` means the probe saw the app answer. `gated` means only the access
   * gate answered, so the app behind it was never observed. That value is the
   * machine-readable form of the `environment-url-unverified` warning, for CI
   * that needs to fail on it. `unprobed` means the project has no page route to
   * check.
   */
  urlVerification: "served" | "gated" | "unprobed";
  protected: boolean;
  routingConvergence: DeploymentRoutingConvergence | null;
  commitSha: string | null;
  sourceDigest: string;
  controlPlane: string;
  branch: string;
}

/** Whether Preview serves the pushed source; see {@link LiveSourceResult.sourceMatch}. */
export type SourceMatch = "confirmed" | "unconfirmed" | "unavailable";

/**
 * Source published to an environment that renders a branch live.
 *
 * Veryfront's managed Preview environment serves the latest source on main
 * directly, so publishing there is a push followed by a readiness probe. No
 * release or deployment exists, which is why this result carries neither.
 */
export interface LiveSourceResult {
  projectId: string;
  projectSlug: string;
  environment: string;
  environmentId: string;
  url: string;
  /**
   * What the readiness probe established about {@link LiveSourceResult.url}.
   *
   * `responded` means the Preview URL answered with the app, not that it
   * answered with the source just pushed: a replica can still serve the
   * previous source for a moment. `gated` and `unprobed` mean the same as in
   * {@link DeployResult.urlVerification}. {@link LiveSourceResult.sourceMatch}
   * says whether the response came from the pushed source.
   */
  urlVerification: "responded" | "gated" | "unprobed";
  /**
   * Whether Preview serves the source just pushed, read from the source
   * snapshot a response past the access gate names.
   *
   * `confirmed`: Preview named the snapshot of the pushed branch. `unconfirmed`:
   * the branch no longer matches the push receipt, it still named another
   * snapshot, or stopped answering when the wait ran out. `unavailable`: there was nothing to compare, because the URL was not
   * served, the environment is not protected, the CLI could not pass its gate,
   * or Preview named no snapshot.
   */
  sourceMatch: SourceMatch;
  protected: boolean;
  commitSha: string | null;
  sourceDigest: string;
  controlPlane: string;
  branch: string;
}
