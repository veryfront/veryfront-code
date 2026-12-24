import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  APP_ROUTE_CONTENT,
  createPushedProject,
  InMemoryDeployControlPlane,
  PROJECT_ID,
  withDeployEnv,
  withFetchStub,
} from "../../../../cli/test-utils/deploy-test-support.ts";
import { createDeployProject } from "../../../../cli/shared/deployment/deploy-project.ts";
import { DEPENDENCY_LOCKFILE_PATH } from "../../../../cli/shared/deployment/server-owned-source.ts";
import {
  readPushReceipt,
  writePushReceipt,
} from "../../../../cli/shared/deployment-provenance.ts";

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
/** The file the API writes beside the manifest when it resolves declarations. */
const DEPENDENCY_LOCKFILE = {
  path: DEPENDENCY_LOCKFILE_PATH,
  content: JSON.stringify(
    { version: 1, pins: { react: { declared: "^19.2.4", version: "19.3.1" } } },
    null,
    2,
  ) + "\n",
};
/** The same file after the API resolved a changed declaration. */
const REWRITTEN_LOCKFILE_CONTENT = JSON.stringify(
  { version: 1, pins: { react: { declared: "^19.3.0", version: "19.3.1" } } },
  null,
  2,
) + "\n";

/** The branch as the API leaves it once it rewrites the lockfile in place. */
function rewriteLockfile(
  files: Array<{ path: string; content: string }>,
): Array<{ path: string; content: string }> {
  return files.map((file) =>
    file.path === DEPENDENCY_LOCKFILE.path
      ? { ...file, content: REWRITTEN_LOCKFILE_CONTENT }
      : file
  );
}

/**
 * Publish to a Preview whose app answers 200 behind the gate, naming the
 * source snapshot `served(attempt)` returns, or none for `null`.
 */
async function publish(options: {
  protected: boolean;
  expected: string | undefined;
  served: (attempt: number) => string | null;
  /** The source the API stores for the branch; defaults to the pushed source. */
  packageJson?: string;
  pinnedPackageJson?: string;
  dependencyPreimages?: Array<Readonly<Record<string, string>>>;
  noPage?: boolean;
  ensurePushed?: boolean;
  /** Extra files the receipt's pushed source covers, as a preserved remote file would be. */
  extraPushedFiles?: Array<{ path: string; content: string }>;
  /** Leave the receipt naming only the pushed tree, as an earlier CLI wrote it. */
  receiptOmitsServerOwnedDigest?: boolean;
  storedSource?: Array<{ path: string; content: string }>;
  /** Edit the branch the API stores, leaving every other file as pushed. */
  mutateStoredSource?: (
    files: Array<{ path: string; content: string }>,
  ) => Array<{ path: string; content: string }>;
  /** Answer the source probe with this redirect instead of a page. */
  redirect?: string;
  /** The control plane never answers the branch read. */
  branchReadHangs?: boolean;
  /** Model an API write landing after the initial branch read. */
  onFirstProbe?: (controlPlane: InMemoryDeployControlPlane) => void;
}) {
  const { projectDir, files } = await createPushedProject([
    ...(options.packageJson === undefined
      ? []
      : [{ path: "package.json", content: options.packageJson }]),
    ...(options.extraPushedFiles ?? []),
  ]);
  if (options.noPage) await Deno.remove(`${projectDir}/app/page.tsx`);
  if (options.receiptOmitsServerOwnedDigest) {
    const receipt = await readPushReceipt(projectDir);
    if (!receipt) throw new Error("expected a push receipt to rewrite");
    const { version: _version, serverOwnedOmittedSourceDigest: _omitted, ...rest } = receipt;
    await writePushReceipt(projectDir, rest);
  }
  const controlPlane = new InMemoryDeployControlPlane();
  controlPlane.environmentDomains = ["https://my-project.preview.veryfront.com"];
  controlPlane.environmentProtected = options.protected;
  controlPlane.environmentAccessToken = EXCHANGED_SESSION_TOKEN;
  controlPlane.branchSourceSnapshot = options.expected;
  controlPlane.branchSourceSnapshotHangs = options.branchReadHangs ?? false;
  const storedSource = options.storedSource ??
    files.map((file) =>
      file.path === "package.json" && options.pinnedPackageJson !== undefined
        ? { ...file, content: options.pinnedPackageJson }
        : file
    );
  controlPlane.releaseFiles = options.mutateStoredSource?.(storedSource) ?? storedSource;
  controlPlane.dependencyPreimages = options.dependencyPreimages ??
    [{ react: "^19.2.4" }, { react: "19.3.1" }];
  /** Branch reads seen before the first probe, so ordering is observable. */
  let branchReadsBeforeFirstProbe: number | undefined;
  let attempts = 0;
  try {
    const outcome = await withFetchStub(() => {
      branchReadsBeforeFirstProbe ??= controlPlane.branchSourceSnapshotRequests.length;
      if (attempts === 0) options.onFirstProbe?.(controlPlane);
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
        source: options.ensurePushed
          ? { kind: "ensure-pushed", refreshStaleSource: true }
          : { kind: "already-pushed" },
      }));
    if (outcome.kind !== "live-source") throw new Error(`unexpected outcome ${outcome.kind}`);
    return { result: outcome.result, attempts, controlPlane, branchReadsBeforeFirstProbe };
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
      // Initial capture, then one validation for each stale source probe.
      assertEquals(controlPlane.branchSourceSnapshotRequests, [
        { projectId: PROJECT_ID, branch: "main" },
        { projectId: PROJECT_ID, branch: "main" },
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

  it("confirms API-proven dependency pins without dropping receipt provenance", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        ensurePushed: true,
        expected: PUSHED,
        served: () => PUSHED,
        packageJson: JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n",
        pinnedPackageJson: JSON.stringify({ dependencies: { react: "19.3.1" } }, null, 2) + "\n",
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("confirms API pins that land after the initial branch read", async () => {
    await withDeployEnv(async () => {
      const pinned = JSON.stringify({ dependencies: { react: "19.3.1" } }, null, 2) + "\n";
      const { result } = await publish({
        protected: true,
        ensurePushed: true,
        expected: PREVIOUS,
        served: () => PUSHED,
        packageJson: JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n",
        onFirstProbe(controlPlane) {
          controlPlane.branchSourceSnapshot = PUSHED;
          controlPlane.releaseFiles = controlPlane.releaseFiles.map((file) =>
            file.path === "package.json" ? { ...file, content: pinned } : file
          );
        },
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("confirms pins when their provenance becomes visible after the initial read", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        ensurePushed: true,
        expected: PUSHED,
        served: () => PUSHED,
        packageJson: JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n",
        pinnedPackageJson: JSON.stringify({ dependencies: { react: "19.3.1" } }, null, 2) + "\n",
        dependencyPreimages: [],
        onFirstProbe(controlPlane) {
          controlPlane.dependencyPreimages = [{ react: "^19.2.4" }, { react: "19.3.1" }];
        },
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm a foreign edit that lands after the initial branch read", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        expected: PREVIOUS,
        served: () => PUSHED,
        onFirstProbe(controlPlane) {
          controlPlane.branchSourceSnapshot = PUSHED;
          controlPlane.releaseFiles = controlPlane.releaseFiles.map((file) =>
            file.path === "app/page.tsx"
              ? { ...file, content: APP_ROUTE_CONTENT + "// foreign push" }
              : file
          );
        },
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("confirms a dependency lockfile the API wrote after the push", async () => {
    await withDeployEnv(async () => {
      // The write landed before `up` first listed the branch, so the branch
      // lists a file the push never uploaded from the first read on.
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        packageJson: JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n",
        mutateStoredSource: (files) => [...files, DEPENDENCY_LOCKFILE],
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("confirms a dependency lockfile that lands on the first probe", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        expected: PREVIOUS,
        served: () => PUSHED,
        packageJson: JSON.stringify({ dependencies: { react: "^19.2.4" } }, null, 2) + "\n",
        onFirstProbe(controlPlane) {
          controlPlane.branchSourceSnapshot = PUSHED;
          controlPlane.releaseFiles = [...controlPlane.releaseFiles, DEPENDENCY_LOCKFILE];
        },
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm a foreign edit that arrives beside the lockfile", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        mutateStoredSource: (files) => [
          ...files.map((file) =>
            file.path === "app/page.tsx"
              ? { ...file, content: APP_ROUTE_CONTENT + "// foreign push" }
              : file
          ),
          DEPENDENCY_LOCKFILE,
        ],
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("confirms a rewrite of a lockfile the branch already carried", async () => {
    await withDeployEnv(async () => {
      // Editing a declaration reopens resolution, so the API rewrites a
      // lockfile the push preserved. Setting that one file aside leaves the
      // receipt's own omission and the branch's agreeing.
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        extraPushedFiles: [DEPENDENCY_LOCKFILE],
        mutateStoredSource: rewriteLockfile,
      });
      assertEquals(result.sourceMatch, "confirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm a foreign edit beside a rewritten lockfile", async () => {
    await withDeployEnv(async () => {
      // The omission covers the lockfile and nothing else, so the edit beside
      // it is exactly the drift the comparison exists to catch.
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        extraPushedFiles: [DEPENDENCY_LOCKFILE],
        mutateStoredSource: (files) =>
          rewriteLockfile(files).map((file) =>
            file.path === "app/page.tsx"
              ? { ...file, content: APP_ROUTE_CONTENT + "// foreign push" }
              : file
          ),
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm a rewrite against a receipt that records no omission", async () => {
    await withDeployEnv(async () => {
      // A receipt an earlier CLI wrote names only the tree as it was pushed.
      // Nothing there says which lockfile that tree held, so a rewrite against
      // it fails closed rather than being read as the API's own write.
      const { result } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PUSHED,
        extraPushedFiles: [DEPENDENCY_LOCKFILE],
        receiptOmitsServerOwnedDigest: true,
        mutateStoredSource: rewriteLockfile,
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("bounds a branch reconciliation that never answers", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        expected: PREVIOUS,
        served: () => PUSHED,
        onFirstProbe(controlPlane) {
          controlPlane.branchSourceSnapshotHangs = true;
        },
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm another developer's source when up reuses its receipt", async () => {
    await withDeployEnv(async () => {
      const { result } = await publish({
        protected: true,
        ensurePushed: true,
        expected: PREVIOUS,
        served: () => PREVIOUS,
        storedSource: [{ path: "app/page.tsx", content: APP_ROUTE_CONTENT + "// foreign push" }],
      });
      assertEquals(result.sourceMatch, "unconfirmed");
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not download the branch when there is no page to probe", async () => {
    await withDeployEnv(async () => {
      const { result, controlPlane, attempts } = await publish({
        protected: true,
        noPage: true,
        expected: PUSHED,
        served: () => PUSHED,
        branchReadHangs: true,
      });
      assertEquals(result.sourceMatch, "unavailable");
      assertEquals(controlPlane.branchSourceSnapshotRequests, []);
      assertEquals(attempts, 0);
    }, { VERYFRONT_API_TOKEN: API_KEY_TOKEN });
  });

  it("does not confirm when the served fingerprint changes after the branch read", async () => {
    await withDeployEnv(async () => {
      // The branch matches the receipt when captured, but Preview now names
      // a different snapshot. The receipt must not confirm that response.
      const { result, branchReadsBeforeFirstProbe, controlPlane } = await publish({
        protected: true,
        expected: PUSHED,
        served: () => PREVIOUS,
      });

      assertEquals(branchReadsBeforeFirstProbe, 1);
      // Each completed mismatch remains eligible until the deadline. The
      // number of probes depends on branch-read duration; every read must
      // still validate the same project and branch against the receipt.
      assertEquals(controlPlane.branchSourceSnapshotRequests.length > 1, true);
      for (const request of controlPlane.branchSourceSnapshotRequests) {
        assertEquals(request, { projectId: PROJECT_ID, branch: "main" });
      }
      assertEquals(result.sourceMatch, "unconfirmed");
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
