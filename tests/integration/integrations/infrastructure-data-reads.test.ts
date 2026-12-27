import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { historicalToolSummaries } from "#veryfront/integrations/_tool_summaries.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

function readEndpoint(id: string) {
  const connector = connectors.find((candidate) => candidate.name === id.split("__")[0]);
  const tool = connector?.tools.find((candidate) => candidate.id === id);
  assert(tool?.endpoint, `Missing catalog endpoint for ${id}`);
  assertEquals(tool.kind, "read");
  assertEquals(tool.requiresWrite, false);
  if (tool.endpoint.type !== "graphql") {
    assertEquals(toolDefinition({ ...tool, id }, tool.endpoint, []).annotations, {
      readOnlyHint: true,
      destructiveHint: false,
    });
  }
  return tool.endpoint;
}

type ReadCase = [
  id: string,
  args: Record<string, unknown>,
  expectedUrl: string,
  header?: [string, string],
];

const reads: ReadCase[] = [
  [
    "cloudflare__get_dns_record",
    { zoneId: "zone", recordId: "record" },
    "https://api.cloudflare.com/client/v4/zones/zone/dns_records/record",
  ],
  [
    "digitalocean__list_droplet_snapshots",
    { dropletId: "42", page: 2 },
    "https://api.digitalocean.com/v2/droplets/42/snapshots?page=2&per_page=20",
  ],
  ["fly-io__list_volumes", { appName: "shop" }, "https://api.machines.dev/v1/apps/shop/volumes"],
  [
    "heroku__list_formation",
    { appIdOrName: "shop" },
    "https://api.heroku.com/apps/shop/formation",
    ["Accept", "application/vnd.heroku+json; version=3"],
  ],
  ["hetzner__list_volumes", {}, "https://api.hetzner.cloud/v1/volumes?page=1&per_page=25"],
  [
    "ionos__list_volumes",
    { datacenterId: "dc" },
    "https://api.ionos.com/cloudapi/v6/datacenters/dc/volumes?depth=1&limit=25&offset=0",
  ],
  [
    "netlify__list_builds",
    { siteId: "site" },
    "https://api.netlify.com/api/v1/sites/site/builds?page=1&per_page=20",
  ],
  [
    "render__list_postgres",
    { cursor: "next" },
    "https://api.render.com/v1/postgres?limit=20&cursor=next",
  ],
  [
    "vercel__list_project_domains",
    { idOrName: "shop", verified: "false" },
    "https://api.vercel.com/v9/projects/shop/domains?verified=false&limit=20",
  ],
  [
    "vercel__get_project_domain",
    { idOrName: "shop", domain: "shop.example.com", teamId: "team_1" },
    "https://api.vercel.com/v9/projects/shop/domains/shop.example.com?teamId=team_1",
  ],
  [
    "vercel__list_dns_records",
    { domain: "example.com" },
    "https://api.vercel.com/v5/domains/example.com/records?limit=20",
  ],
  [
    "vercel__list_dns_records",
    { domain: "example.com", until: 1612264332000 },
    "https://api.vercel.com/v5/domains/example.com/records?limit=20&until=1612264332000",
  ],
  [
    "stackit__list_volumes",
    { projectId: "project", region: "eu01" },
    "https://iaas.api.stackit.cloud/v2/projects/project/regions/eu01/volumes",
  ],
  [
    "supabase__list_functions",
    { ref: "proj" },
    "https://api.supabase.com/v1/projects/proj/functions",
  ],
  [
    "neon__get_operation",
    { projectId: "proj", operationId: "op" },
    "https://console.neon.tech/api/v2/projects/proj/operations/op",
  ],
  [
    "planetscale__get_branch_schema",
    { organization: "org", database: "db", branch: "main" },
    "https://api.planetscale.com/v1/organizations/org/databases/db/branches/main/schema",
  ],
  [
    "mongodb-atlas__list_processes",
    { groupId: "group" },
    "https://cloud.mongodb.com/api/atlas/v2/groups/group/processes?itemsPerPage=100&pageNum=1",
    ["Accept", "application/vnd.atlas.2025-03-12+json"],
  ],
  ["redis-cloud__get_task", { taskId: "task" }, "https://api.redislabs.com/v1/tasks/task"],
  [
    "clickhouse__list_backups",
    { organizationId: "org", serviceId: "svc" },
    "https://api.clickhouse.cloud/v1/organizations/org/services/svc/backups",
  ],
  [
    "snowflake__get_statement",
    { account: "org-account", statementHandle: "stmt" },
    "https://org-account.snowflakecomputing.com/api/v2/statements/stmt",
    ["X-Snowflake-Authorization-Token-Type", "PROGRAMMATIC_ACCESS_TOKEN"],
  ],
  [
    "databricks__get_sql_warehouse",
    { warehouseId: "wh" },
    "https://workspace.example.com/api/2.0/sql/warehouses/wh",
  ],
  [
    "pinecone__fetch_vectors",
    { indexHostPrefix: "my-index.svc.us", ids: ["a", "b"], namespace: "books" },
    "https://my-index.svc.us.pinecone.io/vectors/fetch?ids=a&ids=b&namespace=books",
    ["X-Pinecone-API-Version", "2025-10"],
  ],
  [
    "qdrant__get_point",
    { collection_name: "docs", id: "42" },
    "https://cluster.example.com:6333/collections/docs/points/42",
  ],
  [
    "weaviate__list_tenants",
    { className: "Article" },
    "https://cluster.example.com/v1/schema/Article/tenants",
  ],
  ["daytona__list_volumes", {}, "https://app.daytona.io/api/volumes"],
  [
    "e2b__get_sandbox_metrics",
    { sandboxID: "sandbox", start: 123, end: 456 },
    "https://api.e2b.app/sandboxes/sandbox/metrics?start=123&end=456",
  ],
  [
    "sprites__get_network_policy",
    { name: "shop" },
    "https://api.sprites.dev/v1/sprites/shop/policy/network",
  ],
];

const domainResponses: Record<string, unknown> = {
  vercel__list_project_domains: {
    domains: [{ name: "shop.example.com", verified: false }],
    pagination: { next: null },
  },
  vercel__get_project_domain: { name: "shop.example.com", verified: true },
  vercel__list_dns_records: {
    records: [{ id: "rec_1", name: "www", type: "CNAME", value: "cname.vercel-dns.com" }],
  },
};

describe("Infrastructure and data reads", () => {
  for (const [id, args, expectedUrl, header] of reads) {
    const page = args.until ? " (next page)" : "";
    it(`sends a read-only request for ${id}${page}`, async () => {
      const endpoint = readEndpoint(id);
      // The local tool source binds environment hosts before calling the REST executor.
      const url = endpoint.url.replace("{{env.DATABRICKS_HOST}}", "workspace.example.com")
        .replace("{{env.QDRANT_CLUSTER_HOST}}", "cluster.example.com")
        .replace("{{env.WEAVIATE_CLUSTER_HOST}}", "cluster.example.com");
      const response = domainResponses[id] ?? { id: "fixture" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName: id.split("__")[0]!,
        toolId: id,
        endpoint: { ...endpoint, url },
        args,
        authHeaders: {},
        allowedOrigin: new URL(expectedUrl).origin,
        transport: ({ url, init }) => {
          assertEquals(init.method, "GET");
          assertEquals(url.href, expectedUrl);
          if (header) assertEquals(new Headers(init.headers).get(header[0]), header[1]);
          return Promise.resolve(Response.json(response));
        },
      });
      assertEquals(result, response);
    });
  }

  it("keeps the next page cursor in Vercel domain and DNS summaries", () => {
    for (const id of ["vercel__list_project_domains", "vercel__list_dns_records"]) {
      assertEquals(historicalToolSummaries[id]?.outputFields, [
        { name: "pagination", kind: "object" },
      ]);
      assert(readEndpoint(id).params?.until?.description?.includes("pagination.next"));
    }
  });

  it("describes the STACKIT label selector for volumes", () => {
    const endpoint = readEndpoint("stackit__list_volumes");
    assert(endpoint.params?.label_selector?.description?.includes("volumes"));
  });

  it("binds the Railway service ID to a hosted GraphQL query", () => {
    const endpoint = readEndpoint("railway__get_service");
    assertEquals(endpoint.type, "graphql");
    assertEquals(endpoint.method, "POST");
    assertEquals(endpoint.url, "https://backboard.railway.com/graphql/v2");
    assertEquals(
      endpoint.query,
      "query($id: String!) { service(id: $id) { id name icon createdAt projectId } }",
    );
    assertEquals(endpoint.params?.id?.in, "body");
    assertEquals(endpoint.params?.id?.required, true);
    assertEquals(endpoint.response?.transform, "service");
  });
});
