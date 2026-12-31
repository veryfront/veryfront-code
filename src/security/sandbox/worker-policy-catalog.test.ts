import { assert, assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  snapshotRequiredSourceIntegrationPolicy,
  snapshotSourceIntegrationPolicy,
  snapshotWorkerSkillCatalogField,
} from "./worker-policy-catalog.ts";

describe("worker policy and skill catalog snapshots", () => {
  it("detaches and freezes policy restrictions in canonical order", () => {
    const allowedToolIds = ["write", "read"];
    const policy = snapshotRequiredSourceIntegrationPolicy({
      sourceIntegrationPolicy: {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: { mail: { allowedToolIds }, calendar: { allowedToolIds: null } },
      },
    });
    assert(policy.mode === "allowlist");
    assertEquals(allowedToolIds, ["write", "read"]);
    allowedToolIds.length = 0;
    assertEquals(Object.keys(policy.integrations), ["calendar", "mail"]);
    assertEquals(policy.integrations.mail!.allowedToolIds, ["read", "write"]);
    assertEquals(policy.integrations.calendar!.allowedToolIds, null);
    assertEquals(Object.getPrototypeOf(policy.integrations), null);
    assert(Object.isFrozen(policy.integrations.mail!.allowedToolIds));
    assert(Object.isFrozen(policy.integrations.mail));
    assert(Object.isFrozen(policy.integrations));
    assert(Object.isFrozen(policy));
  });

  it("rejects a missing policy and duplicate tool ids", () => {
    assertThrows(() => snapshotRequiredSourceIntegrationPolicy({}), TypeError);
    assertThrows(
      () =>
        snapshotSourceIntegrationPolicy({
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { mail: { allowedToolIds: ["read", "read"] } },
        }),
      TypeError,
      "Invalid source integration policy manifest",
    );
  });

  it("omits absent catalogs and preserves an explicitly empty one", () => {
    assertEquals(snapshotWorkerSkillCatalogField({}), {});
    assertEquals(snapshotWorkerSkillCatalogField({ skills: undefined }), {});
    assertEquals(snapshotWorkerSkillCatalogField({ skills: [] }), { skills: [] });
  });
});
