import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  createPushedProject,
  InMemoryDeployControlPlane,
  PROJECT_ID,
  withDeployEnv,
  withFetchStub,
} from "../../../../cli/test-utils/deploy-test-support.ts";
import { createDeployProject } from "../../../../cli/shared/deployment/deploy-project.ts";

/** A JWT-shaped placeholder, assembled so no token literal sits in the source. */
function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  return [encode({ alg: "RS256" }), encode(payload), "sig"].join(".");
}

const EXCHANGED_SESSION_TOKEN = unsignedJwt({ userId: "u_1", tokenUse: "environment_access" });
/** An API key, which cannot pass the gate itself and so is exchanged first. */
const API_KEY_TOKEN = `vf_${"0".repeat(40)}`;
const PUSHED = "veryfront-source-snapshot-multiset-v1:pushed";
const PREVIOUS = "veryfront-source-snapshot-multiset-v1:previous";

/**
 * Publish to a Preview whose app answers 200 behind the gate, naming the
 * source snapshot `served(attempt)` returns, or none for `null`.
 */
async function publish(options: {
  protected: boolean;
  expected: string | undefined;
  served: (attempt: number) => string | null;
  /** The branch's push digest now; defaults to the digest of the pushed source. */
  branchSourceDigest?: string;
  /** Answer the source probe with this redirect instead of a page. */
  redirect?: string;
  /** The control plane never answers the branch read. */
  branchReadHangs?: boolean;
}) {
  const { projectDir } = await createPushedProject();
  const controlPlane = new InMemoryDeployControlPlane();
  controlPlane.environmentDomains = ["https://my-project.preview.veryfront.com"];
  controlPlane.environmentProtected = options.protected;
  controlPlane.environmentAccessToken = EXCHANGED_SESSION_TOKEN;
  controlPlane.branchSourceSnapshot = options.expected;
  controlPlane.branchSourceDigest = options.branchSourceDigest;
  controlPlane.branchSourceSnapshotHangs = options.branchReadHangs ?? false;
  let attempts = 0;
  try {
    const outcome = await withFetchStub(() => {
      const served = options.served(attempts++);
      const headers: Record<string, string> = served === null
        ? {}
        : { "x-veryfront-source-snapshot": served };
      if (options.redirect) {
        return new Response(null, {
          status: 302,
          headers: { ...headers, location: options.redirect },
        });
      }
      return new Response("ready", { headers });
    }, () =>
      createDeployProject({
        polling: {
          environmentPollIntervalMs: 1,
          environmentTimeoutMs: 1_000,
          // Generous for a loaded machine; only the unconfirmed case waits it out.
          sourceMatchTimeoutMs: 2_000,
        },
        controlPlaneFactory: () => controlPlane,
      }).execute({
        projectDir,
        environment: "preview",
        publish: "live-source",
        mode: "apply",
        source: { kind: "already-pushed" },
      }));
    if (outcome.kind !== "live-source") throw new Error(`unexpected outcome ${outcome.kind}`);
    return { result: outcome.result, attempts, controlPlane };
  } finally {
    await Deno.remove(projectDir, { recursive: true });
  }
}

describe("veryfront up source match", () => {
  it("confirms once the gated Preview names the pushed branch's snapshot", async () => {
    await withDeployEnv(async () => {
      const { result, controlPlane } = await publish({
        protected: true,
        expected: PUSHED,
        served: (attempt) => attempt < 3 ? PREVIOUS : PUSHED,
      });

      assertEquals(result.urlVerification, "responded");
      assertEquals(result.sourceMatch, "confirmed");
      assertEquals(controlPlane.branchSourceSnapshotRequests, [
        { projectId: PROJECT_ID, branch: "main" },
      ]);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("reports unconfirmed when Preview still serves other source at the deadline", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PREVIOUS,
      });

      assertEquals(result.urlVerification, "responded");
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("reports unavailable when Preview names no snapshot", async () => {
    await withDeployEnv(async () => {
      const { result, attempts } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => null,
      });

      assertEquals(result.sourceMatch, "unavailable");
      // The readiness probe and one source probe: a missing header ends the wait.
      assertEquals(attempts, 2);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("stops at a redirect that names no snapshot instead of waiting out the deadline", async () => {
    await withDeployEnv(async () => {
      const { result, attempts } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => null,
        redirect: "https://my-project.preview.veryfront.com/dashboard",
      });

      assertEquals(result.sourceMatch, "unavailable");
      assertEquals(attempts, 2);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("bounds a control plane that never lists the branch by the same timeout", async () => {
    await withDeployEnv(async () => {
      const { result, attempts } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        branchReadHangs: true,
      });

      assertEquals(result.sourceMatch, "unavailable");
      assertEquals(attempts, 1);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("never confirms a push the branch no longer holds", async () => {
    await withDeployEnv(async () => {
      // Someone pushed since: Preview and the branch listing agree on newer source.
      const { result, attempts } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        branchSourceDigest: "sha256:someone-else",
      });

      assertEquals(result.sourceMatch, "unconfirmed");
      assertEquals(attempts, 1);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("reports unavailable without probing an unprotected Preview or a branch without a fingerprint", async () => {
    await withDeployEnv(async () => {
      const unprotected = await publish({
        protected: false,
        expected: PUSHED,
        served: () => PUSHED,
      });
      const unfingerprinted = await publish({
        protected: true,
        expected: undefined,
        served: () => PUSHED,
      });

      assertEquals(unprotected.result.sourceMatch, "unavailable");
      assertEquals(unprotected.attempts, 1);
      // Nothing can be compared, so the branch is never downloaded.
      assertEquals(unprotected.controlPlane.branchSourceSnapshotRequests, []);
      assertEquals(unfingerprinted.result.sourceMatch, "unavailable");
      assertEquals(unfingerprinted.attempts, 1);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });
});
