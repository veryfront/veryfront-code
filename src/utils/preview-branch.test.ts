import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { parseProjectDomain } from "#veryfront/server/utils/domain-parser.ts";
import { previewBranchIds } from "./preview-branch.ts";

describe("previewBranchIds", () => {
  const label = "vfp---0y3mdbdz8bvsyssyv792px9mp-0y3mdbdz8bvsyssyv792px9mq";
  it("recovers both UUIDs only on preview hosts", () => {
    assertEquals(previewBranchIds(parseProjectDomain(`${label}.preview.localhost:3001`)), {
      projectId: "10000000-1000-4000-8000-100000000001",
      branchId: "10000000-1000-4000-8000-100000000002",
    });
    for (
      const host of [
        `${label}.production.veryfront.org`,
        `${label.replace("---", "--")}.preview.veryfront.org`,
        `${label.replace(/0y3/, "zzz")}.preview.veryfront.org`,
        "vfp--feature.preview.veryfront.org",
      ]
    ) {
      assertEquals(previewBranchIds(parseProjectDomain(host)), undefined);
    }
  });
});
