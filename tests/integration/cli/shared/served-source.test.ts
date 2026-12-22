import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { waitForServedSource } from "../../../../cli/shared/deployment/deploy-project.ts";

const target = {
  projectSlug: "source-match",
  environmentName: "preview",
  url: "https://source-match.preview.veryfront.com",
  protected: true,
  apiToken: [
    btoa(JSON.stringify({ alg: "RS256" })),
    btoa(JSON.stringify({ userId: "test-user" })),
    "sig",
  ].join("."),
};
const beforePins = "veryfront-source-snapshot-multiset-v1:before";
const afterPins = "veryfront-source-snapshot-multiset-v1:after";

function servePinnedSource() {
  return Promise.resolve(
    new Response("ready", {
      headers: { "x-veryfront-source-snapshot": afterPins },
    }),
  );
}

describe("served source reconciliation", () => {
  for (const failure of ["unavailable", "rejected"] as const) {
    it(`confirms recovered pinned source after a ${failure} read`, async () => {
      let reads = 0;
      const result = await withMockFetch(servePinnedSource, () =>
        waitForServedSource(target, beforePins, {
          timeoutMs: 100,
          pollIntervalMs: 1,
          refreshExpectedSnapshot: () => {
            reads++;
            if (reads === 1) {
              return failure === "rejected"
                ? Promise.reject(new Error("branch read unavailable"))
                : Promise.resolve(undefined);
            }
            return Promise.resolve(afterPins);
          },
        }));
      assertEquals(result, "confirmed");
      assertEquals(reads, 2);
    });
  }

  for (const firstRead of [null, beforePins]) {
    it(`confirms pinned source after a completed read returns ${firstRead}`, async () => {
      let reads = 0;
      const result = await withMockFetch(servePinnedSource, () =>
        waitForServedSource(target, beforePins, {
          timeoutMs: 100,
          pollIntervalMs: 1,
          refreshExpectedSnapshot: () => {
            reads++;
            return Promise.resolve(reads === 1 ? firstRead : afterPins);
          },
        }));
      assertEquals(result, "confirmed");
      assertEquals(reads, 2);
    });
  }

  it("confirms a refreshed receipt-validated fingerprint", async () => {
    let reads = 0;
    const result = await withMockFetch(
      servePinnedSource,
      () =>
        waitForServedSource(target, beforePins, {
          timeoutMs: 100,
          pollIntervalMs: 1,
          refreshExpectedSnapshot: () => {
            reads++;
            return Promise.resolve(afterPins);
          },
        }),
    );
    assertEquals(result, "confirmed");
    assertEquals(reads, 1);
  });

  it("reconciles a new served snapshot after an earlier read still saw pre-pin source", async () => {
    let probes = 0;
    let reads = 0;
    const result = await withMockFetch(() => {
      probes++;
      return Promise.resolve(
        new Response("ready", {
          headers: {
            "x-veryfront-source-snapshot": probes === 1
              ? "veryfront-source-snapshot-multiset-v1:older"
              : afterPins,
          },
        }),
      );
    }, () =>
      waitForServedSource(target, beforePins, {
        timeoutMs: 100,
        pollIntervalMs: 1,
        refreshExpectedSnapshot: () => {
          reads++;
          return Promise.resolve(reads === 1 ? beforePins : afterPins);
        },
      }));
    assertEquals(result, "confirmed");
    assertEquals(reads, 2);
  });

  it("reconciles an initially unproven pin write", async () => {
    const result = await withMockFetch(servePinnedSource, () =>
      waitForServedSource(target, null, {
        timeoutMs: 100,
        refreshExpectedSnapshot: () => Promise.resolve(afterPins),
      }));
    assertEquals(result, "confirmed");
  });

  it("keeps the validated fingerprint when a refresh read fails", async () => {
    let probes = 0;
    const result = await withMockFetch(() => {
      probes++;
      return Promise.resolve(
        new Response("ready", {
          headers: {
            "x-veryfront-source-snapshot": probes === 1
              ? "veryfront-source-snapshot-multiset-v1:older"
              : beforePins,
          },
        }),
      );
    }, () =>
      waitForServedSource(target, beforePins, {
        timeoutMs: 100,
        pollIntervalMs: 1,
        refreshExpectedSnapshot: () => Promise.resolve(undefined),
      }));
    assertEquals(result, "confirmed");
  });

  it("does not adopt a served fingerprint when the refreshed receipt mismatches", async () => {
    let reads = 0;
    const result = await withMockFetch(
      servePinnedSource,
      () =>
        waitForServedSource(target, beforePins, {
          timeoutMs: 100,
          pollIntervalMs: 1,
          refreshExpectedSnapshot: () => {
            reads++;
            return Promise.resolve(null);
          },
        }),
    );
    assertEquals(result, "unconfirmed");
    assertEquals(reads > 1, true);
  });
});
