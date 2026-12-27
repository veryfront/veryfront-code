import "#veryfront/schemas/_test-setup.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { connectors } from "#veryfront/integrations/_data.ts";
import { toolDefinition } from "../../../src/integrations/local-tool-source.ts";
import { executeLocalIntegrationEndpoint } from "../../../src/integrations/local-endpoint-executor.ts";

const reads: [id: string, args: Record<string, unknown>, expectedUrl: string][] = [
  [
    "openai__list_vector_stores",
    { after: "vs_1" },
    "https://api.openai.com/v1/vector_stores?limit=20&after=vs_1",
  ],
  [
    "anthropic__list_invites",
    { after_id: "invite_1" },
    "https://api.anthropic.com/v1/organizations/invites?limit=20&after_id=invite_1",
  ],
  [
    "openai__list_batches",
    { after: "batch_1" },
    "https://api.openai.com/v1/batches?limit=20&after=batch_1",
  ],
  [
    "gemini__list_file_search_stores",
    { pageToken: "a+b" },
    "https://generativelanguage.googleapis.com/v1beta/fileSearchStores?pageSize=10&pageToken=a%2Bb",
  ],
  ["mistral__list_files", { page: 0 }, "https://api.mistral.ai/v1/files?page=0&page_size=20"],
  ["cohere__get_embed_job", { id: "job-1" }, "https://api.cohere.com/v1/embed-jobs/job-1"],
  ["groq__get_batch", { batch_id: "batch_1" }, "https://api.groq.com/openai/v1/batches/batch_1"],
  ["groq__list_files", {}, "https://api.groq.com/openai/v1/files"],
  [
    "fireworks-ai__list_datasets",
    { account_id: "team", pageToken: "next" },
    "https://api.fireworks.ai/v1/accounts/team/datasets?pageSize=20&pageToken=next",
  ],
  ["together-ai__list_files", {}, "https://api.together.ai/v1/files"],
  [
    "openrouter__get_activity",
    { date: "2026-12-20" },
    "https://openrouter.ai/api/v1/activity?date=2026-12-20",
  ],
  [
    "huggingface__list_model_files",
    { namespace: "org", repo: "model", rev: "main" },
    "https://huggingface.co/api/models/org/model/tree/main",
  ],
  [
    "stability-ai__list_signature_models",
    { cursor: "abc" },
    "https://api.stability.ai/v2/fine-tuning?limit=20&cursor=abc",
  ],
  [
    "elevenlabs__list_agents",
    { cursor: "abc" },
    "https://api.elevenlabs.io/v1/convai/agents?page_size=20&cursor=abc",
  ],
  [
    "deepgram__get_project_usage",
    { project_id: "p", start: "2026-12-01", end: "2026-12-10" },
    "https://api.deepgram.com/v1/projects/p/usage?start=2026-12-01&end=2026-12-10",
  ],
  [
    "voyage-ai__list_batches",
    { after: "batch-1" },
    "https://api.voyageai.com/v1/batches?limit=20&after=batch-1",
  ],
  ["voyage-ai__get_batch", { batch_id: "batch-1" }, "https://api.voyageai.com/v1/batches/batch-1"],
  [
    "portkey__list_prompts",
    { collection_id: "c", current_page: 2 },
    "https://api.portkey.ai/v1/prompts?collection_id=c&current_page=2&page_size=20",
  ],
  [
    "langfuse__list_prompts",
    { label: "prod", page: 2 },
    "https://cloud.langfuse.com/api/public/v2/prompts?label=prod&page=2&limit=20",
  ],
  [
    "langsmith__list_feedback",
    { run: "00000000-0000-4000-8000-000000000001", offset: 20 },
    "https://api.smith.langchain.com/api/v1/feedback?run=00000000-0000-4000-8000-000000000001&limit=20&offset=20",
  ],
  [
    "exa__list_websets",
    { cursor: "next" },
    "https://api.exa.ai/websets/v0/websets?limit=25&cursor=next",
  ],
  [
    "serpapi__get_archived_search",
    { search_id: "search1" },
    "https://serpapi.com/searches/search1",
  ],
  [
    "unstructured__get_job",
    { job_id: "id1" },
    "https://platform.unstructuredapp.io/api/v1/jobs/id1",
  ],
];

describe("AI and search inventory and status reads", () => {
  for (const [id, args, expectedUrl] of reads) {
    it(`exposes and executes ${id} as a read`, async () => {
      const connectorName = id.split("__")[0]!;
      const connector = connectors.find((candidate) => candidate.name === connectorName);
      const tool = connector?.tools.find((candidate) => candidate.id === id);
      assert(tool?.endpoint, `Missing catalog endpoint for ${id}`);
      assertEquals(tool.kind, "read");
      assertEquals(tool.requiresWrite, false);
      const endpoint = tool.endpoint;
      assertEquals(toolDefinition({ ...tool, id }, endpoint, []).annotations, {
        readOnlyHint: true,
        destructiveHint: false,
      });
      const response = { data: [{ id: "fixture" }], next_cursor: "next" };
      const result = await executeLocalIntegrationEndpoint({
        connectorName,
        toolId: id,
        endpoint: {
          ...endpoint,
          url: endpoint.url.replace("{{env.LANGFUSE_HOST}}", "cloud.langfuse.com"),
        },
        args,
        authHeaders: {},
        allowedOrigin: new URL(expectedUrl).origin,
        transport: ({ url, init }) => {
          assertEquals(init.method, "GET");
          assertEquals(url.href, expectedUrl);
          if (connectorName === "anthropic") {
            assertEquals(new Headers(init.headers).get("anthropic-version"), "2023-06-01");
          }
          return Promise.resolve(Response.json(response));
        },
      });
      assertEquals(result, response);
    });
  }
});
