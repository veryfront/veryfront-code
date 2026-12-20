import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertNotStrictEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  applySourceIntegrationPolicy,
  intersectSourceIntegrationPolicies,
  isIntegrationToolAllowedBySourcePolicy,
  isSourceIntegrationPolicyManifest,
  MAX_REGISTERED_MCP_SERVER_TOOL_NAME_LENGTH,
  normalizeSourceIntegrationPolicy,
  parseIntegrationToolIdentity,
  parseRegisteredMcpServerToolName,
  parseSourceIntegrationPolicyManifest,
  resolveSourceIntegrationPolicyManifest,
} from "./source-policy.ts";

describe("source integration policy", () => {
  it("treats an absent source policy as unrestricted", () => {
    const policy = normalizeSourceIntegrationPolicy(undefined);

    assertEquals(policy, { schemaVersion: 1, mode: "unrestricted" });
    assertEquals(
      applySourceIntegrationPolicy(["github__list_repos", "web_search"], policy),
      ["github__list_repos", "web_search"],
    );
  });

  it("uses an empty allow map to deny every integration without affecting local tools", () => {
    const policy = normalizeSourceIntegrationPolicy({ allow: {} });

    assertEquals(policy, {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {},
    });
    assertEquals(
      applySourceIntegrationPolicy(
        ["github__list_repos", "confluence__get_page", "web_search"],
        policy,
      ),
      ["web_search"],
    );
  });

  it("does not trust platform ownership based on a tool name", () => {
    const policy = normalizeSourceIntegrationPolicy({ allow: {} });
    assertEquals(
      applySourceIntegrationPolicy([
        "veryfront__bash",
        "veryfront__get_file",
        "github__list_repos",
        "veryfront__",
        "veryfront__get__file",
        "bash",
      ], policy),
      ["bash"],
    );
  });

  it("allows every tool for a listed integration when allowedTools is omitted", () => {
    const policy = normalizeSourceIntegrationPolicy({
      allow: { confluence: {} },
    });

    assertEquals(isIntegrationToolAllowedBySourcePolicy("confluence__get_page", policy), true);
    assertEquals(isIntegrationToolAllowedBySourcePolicy("confluence__update_page", policy), true);
    assertEquals(isIntegrationToolAllowedBySourcePolicy("github__list_repos", policy), false);
  });

  it("normalizes exact connector-local tool IDs deterministically", () => {
    const policy = normalizeSourceIntegrationPolicy({
      allow: {
        github: { allowedTools: ["list_repos", "get_repo", "list_repos"] },
        confluence: { allowedTools: [] },
      },
    });

    assertEquals(policy, {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        confluence: { allowedToolIds: [] },
        github: { allowedToolIds: ["get_repo", "list_repos"] },
      },
    });
    assertEquals(isIntegrationToolAllowedBySourcePolicy("github__list_repos", policy), true);
    assertEquals(isIntegrationToolAllowedBySourcePolicy("github__delete_repo", policy), false);
    assertEquals(isIntegrationToolAllowedBySourcePolicy("confluence__get_page", policy), false);
  });

  it("recognizes only canonical full integration tool names", () => {
    assertEquals(parseIntegrationToolIdentity("github__list_repos"), {
      integration: "github",
      toolId: "list_repos",
    });
    assertEquals(parseIntegrationToolIdentity("github:list_repos"), null);
    assertEquals(parseIntegrationToolIdentity("github__list__repos"), null);
    assertEquals(parseIntegrationToolIdentity("__list_repos"), null);
    assertEquals(parseIntegrationToolIdentity("github__"), null);
    assertEquals(parseIntegrationToolIdentity("GitHub__list_repos"), null);
    assertEquals(parseIntegrationToolIdentity("github__list repos"), null);
  });

  it("recognizes registered MCP server tool names outside the catalog namespace (#4640)", () => {
    assertEquals(parseIntegrationToolIdentity("acme-crm__searchContacts"), {
      integration: "acme-crm",
      toolId: "searchContacts",
    });
    assertEquals(parseRegisteredMcpServerToolName("acme-crm__get__record"), {
      slug: "acme-crm",
      tool: "get__record",
    });
    // A catalog name or the platform namespace is never a registered server's slug.
    assertEquals(parseRegisteredMcpServerToolName("github__listRepos"), null);
    assertEquals(parseRegisteredMcpServerToolName("veryfront__listProjects"), null);
    assertEquals(parseIntegrationToolIdentity("github__listRepos"), null);
    // Slugs follow `^[a-z][a-z0-9-]{1,39}$`; tools `^[A-Za-z0-9_-]+$`.
    assertEquals(parseRegisteredMcpServerToolName("a__search"), null);
    assertEquals(parseRegisteredMcpServerToolName("Acme__search"), null);
    assertEquals(parseRegisteredMcpServerToolName("acme_crm__search"), null);
    assertEquals(parseRegisteredMcpServerToolName(`${"a".repeat(41)}__search`), null);
    assertEquals(parseRegisteredMcpServerToolName("acme__search.contacts"), null);
    assertEquals(parseRegisteredMcpServerToolName("acme__"), null);
  });

  it("refuses registered MCP server tool names longer than the API serves (#4640)", () => {
    assertEquals(MAX_REGISTERED_MCP_SERVER_TOOL_NAME_LENGTH, 64);
    // `acme-crm__` is 10 characters; the tool part fills the rest.
    const longest = `acme-crm__${"A".repeat(54)}`;
    const tooLong = `acme-crm__${"A".repeat(55)}`;
    assertEquals(longest.length, 64);
    assertEquals(tooLong.length, 65);
    assertEquals(parseRegisteredMcpServerToolName(longest), {
      slug: "acme-crm",
      tool: "A".repeat(54),
    });
    assertEquals(parseIntegrationToolIdentity(longest), {
      integration: "acme-crm",
      toolId: "A".repeat(54),
    });
    assertEquals(parseRegisteredMcpServerToolName(tooLong), null);
    // The capital letters keep the name out of the canonical integration grammar too.
    assertEquals(parseIntegrationToolIdentity(tooLong), null);
  });

  it("narrows registered MCP server tools by their slug like integrations", () => {
    const policy = normalizeSourceIntegrationPolicy({ allow: { github: {} } });
    assertEquals(isIntegrationToolAllowedBySourcePolicy("acme-crm__searchContacts", policy), false);
    assertEquals(
      isIntegrationToolAllowedBySourcePolicy("acme-crm__searchContacts", {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: { "acme-crm": { allowedToolIds: null } },
      }),
      true,
    );
  });

  it("reserves the double-underscore namespace for fail-closed integration tools", () => {
    const policy = normalizeSourceIntegrationPolicy({ allow: { github: {} } });

    assertEquals(
      applySourceIntegrationPolicy(
        ["github__list_repos", "github__list__repos", "custom__local_tool", "local_tool"],
        policy,
      ),
      ["github__list_repos", "local_tool"],
    );
  });

  it("resolves strict internal manifests and fails malformed state closed", () => {
    const valid = {
      schemaVersion: 1 as const,
      mode: "allowlist" as const,
      integrations: { github: { allowedToolIds: ["list_repos"] } },
    };
    assertEquals(resolveSourceIntegrationPolicyManifest(undefined), undefined);
    assertEquals(resolveSourceIntegrationPolicyManifest(valid), valid);
    assertEquals(isSourceIntegrationPolicyManifest(valid), true);

    for (
      const malformed of [
        { schemaVersion: 1, mode: "unrestricted", integrations: {} },
        {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { github: { allowedToolIds: [""] } },
        },
        {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { github: { allowedToolIds: ["list_repos", "list_repos"] } },
        },
        {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { GitHub: { allowedToolIds: ["list_repos"] } },
        },
        {
          schemaVersion: 1,
          mode: "allowlist",
          integrations: { github: { allowedToolIds: ["ListRepos"] } },
        },
      ]
    ) {
      assertEquals(isSourceIntegrationPolicyManifest(malformed), false);
      assertEquals(resolveSourceIntegrationPolicyManifest(malformed), {
        schemaVersion: 1,
        mode: "allowlist",
        integrations: {},
      });
    }
  });

  it("strictly parses a fresh canonical immutable manifest", () => {
    const input = {
      schemaVersion: 1 as const,
      mode: "allowlist" as const,
      integrations: {
        github: { allowedToolIds: ["list_repos", "get_repo"] },
        confluence: { allowedToolIds: null },
      },
    };

    const parsed = parseSourceIntegrationPolicyManifest(input);

    assertEquals(parsed, {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        confluence: { allowedToolIds: null },
        github: { allowedToolIds: ["get_repo", "list_repos"] },
      },
    });
    assertNotStrictEquals(parsed, input);
    assertEquals(Object.isFrozen(parsed), true);
    if (parsed.mode === "allowlist") {
      assertEquals(Object.isFrozen(parsed.integrations), true);
      assertEquals(Object.isFrozen(parsed.integrations.github?.allowedToolIds), true);
    }
    assertThrows(
      () => parseSourceIntegrationPolicyManifest(undefined),
      TypeError,
      "Invalid source integration policy manifest",
    );
  });

  it("intersects independent restrictions without allowing either side to widen access", () => {
    const left = normalizeSourceIntegrationPolicy({
      allow: {
        gmail: { allowedTools: ["list_emails", "get_email"] },
        github: {},
      },
    });
    const right = normalizeSourceIntegrationPolicy({
      allow: {
        gmail: { allowedTools: ["delete_email", "list_emails"] },
        github: {},
        confluence: {},
      },
    });

    assertEquals(intersectSourceIntegrationPolicies(left, right), {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: {
        github: { allowedToolIds: null },
        gmail: { allowedToolIds: ["list_emails"] },
      },
    });
    assertEquals(
      intersectSourceIntegrationPolicies(
        { schemaVersion: 1, mode: "unrestricted" },
        right,
      ),
      right,
    );
    assertEquals(
      intersectSourceIntegrationPolicies(
        left,
        { schemaVersion: 1, mode: "unrestricted" },
      ),
      left,
      "an unrestricted right-hand policy must keep the left restrictions untouched",
    );
  });

  it("keeps the narrower tool allowlist when one side allows every tool", () => {
    const allowAll = normalizeSourceIntegrationPolicy({ allow: { github: {} } });
    const narrowed = normalizeSourceIntegrationPolicy({
      allow: { github: { allowedTools: ["list_repos"] } },
    });
    const expected = {
      schemaVersion: 1,
      mode: "allowlist",
      integrations: { github: { allowedToolIds: ["list_repos"] } },
    } as const;

    assertEquals(
      intersectSourceIntegrationPolicies(allowAll, narrowed),
      expected,
      "an allow-all left side must not discard the right side's tool allowlist",
    );
    assertEquals(
      intersectSourceIntegrationPolicies(narrowed, allowAll),
      expected,
      "an allow-all right side must not discard the left side's tool allowlist",
    );
  });
});
