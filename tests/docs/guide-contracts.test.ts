import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  type GraphqlSchemaSnapshot,
  validateGraphqlOperation,
} from "../../scripts/docs/guide-snippets.ts";

interface GuideContract {
  references: string[];
  snippets: string[];
  verificationHeading?: string;
}

const PUBLIC_DOC_DIRS = ["getting-started", "guides", "concepts"] as const;
const CONCEPT_FILES = new Set<string>([
  "concepts/index.md",
  "concepts/framework-overview.md",
  "concepts/framework-primitives.md",
  "concepts/framework-conventions.md",
  "concepts/app.md",
  "concepts/agent.md",
  "concepts/tool.md",
  "concepts/workflow.md",
  "concepts/task.md",
  "concepts/eval.md",
  "concepts/run.md",
  "concepts/schedule.md",
  "concepts/webhook.md",
  "concepts/prompt.md",
  "concepts/resource.md",
  "concepts/skill.md",
  "concepts/integration.md",
  "concepts/salesforce-integration.md",
  "concepts/mcp-server.md",
  "concepts/sandbox.md",
  "concepts/framework-extensions.md",
]);

async function listPublishedGuideFiles(): Promise<string[]> {
  const guideFiles: string[] = [];
  for (const dir of PUBLIC_DOC_DIRS) {
    for await (const entry of Deno.readDir(`docs/${dir}`)) {
      if (
        entry.isFile && entry.name.endsWith(".md") && entry.name !== "README.md"
      ) {
        guideFiles.push(`${dir}/${entry.name}`);
      } else if (entry.isDirectory) {
        for await (const child of Deno.readDir(`docs/${dir}/${entry.name}`)) {
          if (
            child.isFile && child.name.endsWith(".md") &&
            child.name !== "README.md"
          ) {
            guideFiles.push(`${dir}/${entry.name}/${child.name}`);
          }
        }
      }
    }
  }
  return guideFiles.sort();
}

async function readPublishedGuide(path: string): Promise<string> {
  return await Deno.readTextFile(`docs/${path}`);
}

const GUIDE_CONTRACTS: Record<string, GuideContract> = {
  "guides/api-sdk.md": {
    references: ["./runs.md"],
    snippets: [
      "createProjectsApi",
      "ApiConfig",
      "responseTransport",
      "project_reference",
      "maxResponseBytes",
    ],
  },
  "guides/connect-runtime.md": {
    references: [
      "./agent-service-runtime.md",
      "./runs.md",
      "../api-reference/veryfront/agent.md",
    ],
    snippets: [
      "createExternalAgentWorkerClient",
      'import { Conversation, createConversationsApiTransport } from "veryfront/conversations";',
      '{ projectReference: projectId, title: "Runtime connection demo" }',
      'await conversation.createMessage({ parts: [{ type: "text", text: prompt }] });',
      "createWorker",
      "claimRun",
      "renewRunLease",
      "deleteWorker",
      "ConversationRunEventEncoder",
      "const messageId = run.message_id;",
      "x-csrf-token",
      "project editor access",
      '}, { "Idempotency-Key": admissionKey });',
      "VERYFRONT_PROJECT_ID",
      "veryfront dev",
      "worker_key",
      "completeRun",
      "Runs panel",
    ],
  },
  "guides/agent-service-runtime.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/channels.md",
    ],
    snippets: [
      "startNodeVeryfrontCloudAgentService",
      "trusted deployment wrapper",
      "VERYFRONT_AGENT_SERVICE_URL",
      "/api/runs",
      "managed dedicated servers",
      "`veryfront serve`",
      "do not require a `service.ts`",
    ],
  },
  "guides/agent-events.md": {
    references: ["../api-reference/veryfront/events.md"],
    snippets: [
      "createEventParser",
      "createZodAdapter",
      "parseEvent",
      "EventRecord",
      "toolCallId",
      "childCanonicalRunId",
      "EVENT_SCHEMA_BY_TYPE",
      "EVENT_TYPES",
      "npm install veryfront react@19.2.4 react-dom@19.2.4 @veryfront/ext-schema-zod",
      "deno add npm:veryfront npm:react@19.2.4 npm:react-dom@19.2.4 npm:@veryfront/ext-schema-zod",
      "node verify-events.mjs",
      "bun verify-events.mjs",
      "deno run verify-events.mjs",
      "assert.equal(invalid.success, false)",
      "Event parsing verified.",
    ],
  },
  "guides/agents.md": {
    references: ["../api-reference/veryfront/agent.md"],
    snippets: [
      'eagerTools: ["veryfront__get_project"]',
      'optionalEagerTools: ["veryfront__create_file"]',
      "createAgUiHandler",
      "veryfront__load_skill_reference",
      "RunFinished",
      "// app/api/debug/agent/route.ts",
      "curl http://localhost:3000/api/debug/agent",
    ],
  },
  "guides/build-a-rag-app.md": {
    references: [
      "../api-reference/veryfront/embedding.md",
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/chat.md",
    ],
    snippets: [
      "ragStore",
      "createUploadHandler",
      "../../../store.ts",
      "app/api/ingest/route.ts",
      "indexContentDir",
      "createAgUiHandler",
      "beforeStream",
      "useAttachments",
      ".veryfront/rag/uploads/",
      "DocumentExtractor",
      "XLS, XLSX",
      "OCR is not a separate step.",
      "chunkOptions",
      "AI Gateway",
      "VERYFRONT_DEFAULT_EMBEDDING_MODEL",
      "Studio Knowledge Q&A agents use native source citations",
    ],
  },
  "guides/api-routes.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/middleware.md",
    ],
    snippets: [
      "app/api/hello/route.ts",
      "pages/api/hello.ts",
      "ReadableStream",
    ],
  },
  "guides/application-auth.md": {
    references: [
      "./configuration.md",
      "./middleware.md",
      "./deploying.md",
      "./self-hosting.md",
      "./cloud-environment-access.md",
    ],
    snippets: [
      "security.auth",
      "Authelia",
      "Microsoft Entra ID",
      "AD FS",
      "Active Directory",
      "authorization code flow with PKCE",
      "trustedEndpointOrigins",
      'APP_URL="https://<APP_HOST>"',
      "authorization, token, or JWKS endpoints",
      "veryfront generate auth authelia",
      "groupsComplete: false",
      "encrypted cookies. There is no",
      "trustedProxy",
      "Veryfront Cloud",
    ],
  },
  "guides/chat-hooks.md": {
    references: ["../api-reference/veryfront/chat.md"],
    snippets: [
      "useChat",
      "useAgent",
      "useCompletion",
      "useConversations",
      "useConversation",
      "ConversationStoreError.operation",
      "memoryConversationStore",
      "Deletion is confirm-on-success",
      "JSON-safe plain data",
      "Uncloneable seeds",
      "every seed id must be unique",
      "Web Locks API",
      "2 MiB per serialized index",
      "4 MiB per serialized conversation",
      "1,000 conversations per store",
      "1 KiB per identifier",
      "16 KiB per title",
      "65,536 JSON nodes",
      "CONVERSATION_STORAGE_LIMITS",
      "IndexedDB transactions",
      "API-backed store",
      "There is no unlocked fallback.",
      "Reload or close older tabs",
      "Older app versions cannot read",
      "Export conversations before reverting",
      "never calls an injected store's optional `dispose`",
      "last-writer-wins",
      "durable tombstones",
    ],
  },
  "guides/chat-ui.md": {
    references: [
      "../api-reference/veryfront/chat.md",
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/markdown.md",
    ],
    snippets: [
      "Chat",
      "useChat",
      "createAgUiHandler",
      "Chat.MessageList",
      "Message.Root",
      "theme",
      "attachments",
      "chat context providers",
      "veryfront/markdown",
      "server-rendered",
      "renderCodeBlock",
      "unsafe link protocols",
      "ConversationsProvider",
      "ConversationStoreError",
      "persistenceError.operation",
      "memoryConversationStore",
      "fails closed",
    ],
  },
  "guides/ui-components.md": {
    references: ["../api-reference/veryfront/ui.md"],
    snippets: [
      "veryfront/ui",
      "UIAdapterProvider",
      "useTokenScope",
      "builtin",
      "asChild",
      "baseUiAdapter",
    ],
  },
  "guides/cli-knowledge-ingestion.md": {
    references: ["../api-reference/veryfront/cli.md"],
    snippets: [
      "knowledge_ingest",
      "jq '.ingested'",
      "veryfront knowledge ingest",
    ],
  },
  "guides/ai-gateway-quickstart.md": {
    references: ["./providers.md", "./configuration.md"],
    snippets: [
      "curl https://api.veryfront.com/ai/v1/models",
      "x-veryfront-project-slug",
      'ANTHROPIC_BASE_URL="https://api.veryfront.com/ai"',
      'wire_api = "responses"',
      'web_search = "disabled"',
    ],
  },
  "guides/coding-agents.md": {
    references: [
      "../api-reference/veryfront/mcp.md",
      "../api-reference/veryfront/cli.md",
    ],
    snippets: [
      "veryfront mcp",
      "veryfront dev",
      "mcpServers",
      "~/.claude.json",
      "vf_get_errors",
      "vf_scaffold",
      "tools/list",
    ],
  },
  "guides/choose-a-primitive.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/tool.md",
      "../api-reference/veryfront/workflow.md",
      "../api-reference/veryfront/runs.md",
      "../api-reference/veryfront/integrations.md",
      "../api-reference/veryfront/mcp.md",
      "../api-reference/veryfront/sandbox.md",
      "../api-reference/veryfront/extensions.md",
      "../api-reference/veryfront/eval.md",
    ],
    snippets: [
      "Agent",
      "Tool",
      "Workflow",
      "Task",
      "Eval",
      "Run",
      "Integration",
      "MCP",
      "Sandbox",
    ],
  },
  "getting-started/quickstart.md": {
    references: [
      "../guides/providers.md",
      "../guides/multi-agent.md#local-delegation",
      "../guides/tools.md",
      "../guides/evals.md",
    ],
    snippets: [
      "npm create veryfront@latest support-agent",
      "does not require a Veryfront account or Veryfront Cloud",
      'export OPENAI_API_KEY="<API_KEY>"',
      "npm run eval -- assistant",
      "Self-host",
      "calculator.ts",
      "What is 128 divided by 8?",
      "Inference OpenAI direct",
    ],
  },
  "getting-started/cloud-quickstart.md": {
    references: [
      "./quickstart.md",
      "./deploy-project.md",
      "../guides/deploying.md",
      "../guides/providers.md",
    ],
    snippets: [
      "npm create veryfront@latest support-agent",
      "browser sign-in prompt when needed",
      "new or existing cloud project",
      "npx veryfront@latest push",
      "Veryfront Cloud AI Gateway",
      "npm run eval -- assistant",
      "npx veryfront@latest deploy --env production",
    ],
  },
  "guides/configuration.md": {
    references: ["../api-reference/veryfront/index.md"],
    snippets: [
      "convention over configuration",
      "deviate from those conventions",
      "defineConfig",
      "security.auth",
      "VERYFRONT_API_KEY",
      "getEnv",
    ],
  },
  "guides/data-fetching.md": {
    references: ["../api-reference/veryfront/index.md"],
    snippets: ["getServerData", "getStaticData", "redirect"],
  },
  "guides/deploying.md": {
    references: [
      "../api-reference/veryfront/index.md",
      "../api-reference/veryfront/cli.md",
      "../api-reference/veryfront/server.md",
      "../api-reference/veryfront/observability.md",
      "../api-reference/veryfront/utils.md",
    ],
    snippets: [
      "Pick one deployment boundary",
      "veryfront build",
      "veryfront serve",
      "npx veryfront@latest deploy",
      "last verified Push receipt",
      "prints the environment URL",
      "veryfront open",
      "`APP_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`",
      "VERYFRONT_AUTH_SESSION_SECRET",
    ],
  },
  "guides/cloud-environment-access.md": {
    references: ["./deploying.md"],
    snippets: [
      "protected by default",
      "`authToken` cookie",
      "security.auth.oidc",
      "VERYFRONT_API_KEY",
      "veryfront env token",
      "Anyone with the link",
      "<environment-url>/<route>",
    ],
  },
  "guides/self-hosting.md": {
    references: [
      "../getting-started/quickstart.md",
      "./providers.md",
      "../api-reference/veryfront/server.md",
    ],
    snippets: [
      "does not require a Veryfront account",
      "veryfront build",
      "veryfront serve",
      "ship the whole project directory, not just `dist/`",
      "Dockerfile",
      "Check capability support",
      "Integration tools",
      "security.auth.trustedProxy",
      "createLocalIntegrationToolSource",
      "loadRemoteToolsFromSource",
      "`outlook__upload_attachment`",
      "returns an upload reference, not bytes",
      "up to 25 MiB",
      "Deploy to Kubernetes",
      "--from-env-file=.env",
      "startupProbe:",
      "rollout restart deployment/veryfront-app",
      "kubectl apply -f k8s.yaml",
    ],
  },
  "guides/deploy-from-ci.md": {
    references: [
      "../api-reference/veryfront/cli.md",
      "./configuration.md",
      "./deploying.md",
    ],
    snippets: [
      "veryfront push --branch main --prune --force --dry-run",
      "veryfront push --branch main --prune --force --yes",
      "veryfront deploy --branch main --env staging --yes",
      "veryfront deploy --branch main --env production --yes",
      ".veryfront/push-receipt.json",
      "cancel-in-progress: false",
      "Do not edit or publish directly from Studio `main`",
      "supported text files only",
      "RUNNER_TEMP",
      "NDJSON records",
      "git revert",
    ],
  },
  "guides/extension-authoring.md": {
    references: [
      "../api-reference/veryfront/extensions.md",
      "../api-reference/veryfront/testing.md",
    ],
    snippets: [
      "veryfront extension init",
      "ExtensionFactory",
      "capabilities",
      "ExtensionLoader",
      "tryResolve",
      "veryfront.extension",
      "deno add",
      "setup()",
      "teardown()",
    ],
  },
  "guides/extensions.md": {
    references: ["../api-reference/veryfront/extensions.md"],
    snippets: ["defineConfig", "extRedis", "First-party extension areas"],
  },
  "guides/errors.md": {
    references: [],
    snippets: ["### port-in-use", "**HTTP status:**", "**What to do:**"],
  },
  "guides/evals.md": {
    references: ["../api-reference/veryfront/eval.md"],
    snippets: [
      "missing USD values as `-`",
      "evalAgent",
      "datasets.inline",
      "metrics.answer.contains",
      "metrics.agent.noFailedTools",
      "metrics.knowledge.citationPrecision",
      "isEvalDefinition",
      "summarizeEvalRecords",
      "edit the source file directly",
      "veryfront eval deep-research",
      "--junit",
      "project.evals.read",
      "project.evals.write",
      "project.evals.run",
    ],
  },
  "guides/head-and-seo.md": {
    references: [
      "../api-reference/veryfront/head.md",
      "../api-reference/veryfront/fonts.md",
      "../api-reference/veryfront/context.md",
    ],
    snippets: ["Head", "GoogleFonts", "JSON-LD"],
  },
  "getting-started/index.md": {
    references: [],
    snippets: [
      "Apache-2.0 open-source framework",
      "Choose a path",
      "Local quickstart",
      "Cloud quickstart",
      "Self-host",
      "Continue after the quickstart",
      "Task guides",
      "API reference",
    ],
  },
  "concepts/framework-overview.md": {
    references: [],
    snippets: [
      "Agents",
      "tools",
      "Workflows",
      "Main surfaces",
    ],
  },
  "guides/index.md": {
    references: [],
    snippets: [
      "Guides are recipes for specific goals",
      "Start a project",
      "Build routes",
      "Application authentication",
      "Add AI behavior",
      "Run background work",
      "Connect external systems",
      "Configuration",
      "Workflows",
      "Extensions",
      "Deploy and extend",
      "Self-host Veryfront Code",
      "Manage Cloud deployments",
      "Deploy from CI",
      "Move Studio changes into Git",
    ],
  },
  "concepts/index.md": {
    references: [],
    snippets: [
      "How Veryfront framework primitives",
      "Concepts explain how Veryfront Code is organized",
      "Framework primitives",
      "Framework conventions",
      "Framework extensions",
      "Skill",
    ],
  },
  "concepts/framework-primitives.md": {
    references: [
      "../guides/choose-a-primitive.md",
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/eval.md",
    ],
    snippets: [
      "App",
      "Agent",
      "Tool",
      "Workflow",
      "Task",
      "Eval",
      "Run",
      "Schedule",
      "Prompt",
      "Resource",
      "Skill",
      "MCP server",
      "How primitives combine",
    ],
  },
  "concepts/framework-conventions.md": {
    references: [
      "../guides/project-structure.md",
      "../api-reference/veryfront/index.md",
    ],
    snippets: [
      "Directory roles",
      "Why this matters",
      "agents/",
      "tools/",
    ],
  },
  "concepts/app.md": {
    references: [
      "../guides/pages-and-routing.md",
      "../guides/api-routes.md",
    ],
    snippets: [
      "user-facing surface",
      "routes",
      "request and response boundary",
    ],
  },
  "concepts/agent.md": {
    references: [
      "../guides/agents.md",
      "../api-reference/veryfront/agent.md",
    ],
    snippets: ["ReAct", "Reasoning", "Observation", "AG-UI"],
  },
  "concepts/tool.md": {
    references: [
      "../guides/tools.md",
      "../api-reference/veryfront/tool.md",
    ],
    snippets: ["callable capability", "input", "output"],
  },
  "concepts/workflow.md": {
    references: [
      "../guides/workflows.md",
      "../api-reference/veryfront/workflow.md",
    ],
    snippets: ["multi-step coordination", "durable state", "steps"],
  },
  "concepts/task.md": {
    references: [
      "../guides/tasks.md",
      "../api-reference/veryfront/runs.md",
    ],
    snippets: ["background work", "target", "run"],
  },
  "concepts/eval.md": {
    references: [
      "../guides/evals.md",
      "../api-reference/veryfront/eval.md",
    ],
    snippets: [
      "repeatable quality check",
      "dataset",
      "metrics",
      "eval run",
      "report",
      "project discovery",
      "source file and export name",
      "Studio integration",
    ],
  },
  "concepts/run.md": {
    references: [
      "../guides/runs.md",
      "../api-reference/veryfront/runs.md",
    ],
    snippets: [
      "durable background-work",
      "status",
      "Events",
      "eval target",
      "`output`",
      "`error`",
    ],
  },
  "concepts/schedule.md": {
    references: [
      "../guides/runs.md",
      "../api-reference/veryfront/runs.md",
    ],
    snippets: ["schedule", "runs", "trigger"],
  },
  "concepts/webhook.md": {
    references: [
      "../api-reference/veryfront/webhook.md",
    ],
    snippets: [
      "eventFilter",
      "promptTemplate",
      "64 KiB",
      "filtered event is ignored",
    ],
  },
  "concepts/prompt.md": {
    references: ["../api-reference/veryfront/prompt.md"],
    snippets: ["instruction text", "template variables", "MCP"],
  },
  "concepts/resource.md": {
    references: ["../api-reference/veryfront/resource.md"],
    snippets: ["readable project data", "URI pattern", "MCP"],
  },
  "concepts/skill.md": {
    references: ["../guides/skills.md"],
    snippets: [
      "agent instructions",
      "not an authorization boundary",
      "SKILL.md",
    ],
  },
  "concepts/integration.md": {
    references: [
      "../guides/integrations.md",
      "../api-reference/veryfront/integrations.md",
    ],
    snippets: ["connector metadata", "auth", "remote tool"],
  },
  "concepts/salesforce-integration.md": {
    references: [
      "./integration.md",
      "./mcp-server.md",
    ],
    snippets: [
      "Salesforce MCP",
      "which write actions are allowed",
      "cross-system",
    ],
  },
  "concepts/mcp-server.md": {
    references: [
      "../guides/mcp-server.md",
      "../api-reference/veryfront/mcp.md",
    ],
    snippets: ["assistant-facing", "tools", "prompts"],
  },
  "concepts/sandbox.md": {
    references: [
      "../guides/sandbox.md",
      "../api-reference/veryfront/sandbox.md",
    ],
    snippets: ["isolated command", "file execution", "host process"],
  },
  "concepts/framework-extensions.md": {
    references: [
      "../guides/extensions.md",
      "../guides/extension-authoring.md",
      "../api-reference/veryfront/extensions.md",
    ],
    snippets: [
      "What extensions own",
      "When to use extensions",
      "Contract",
      "Use a normal project module",
    ],
  },
  "guides/integrations.md": {
    references: ["../api-reference/veryfront/integrations.md"],
    snippets: [
      "agent source",
      "Project integration policy is an optional control-plane guardrail",
      "Make your first call",
      "runIntegrationTool",
      "/projects/<PROJECT_SLUG>/mcp",
      "expected_connection_generation_id",
      "Connection inventory",
      "veryfront.config.ts",
      "Managed OAuth",
      "createLocalIntegrationToolSource",
      "loadRemoteToolsFromSource",
      "integrations.allow only narrows",
      "never sends local credentials to Veryfront",
      "Available integrations",
    ],
  },
  "guides/integrations/recovery.md": {
    references: ["../../api-reference/veryfront/integrations.md"],
    snippets: [
      "access_denied",
      "Invalid or expired OAuth connect session",
      "reconnect_required",
      "integration-connection-stale",
      "connection_stale",
      "execution_outcome_unknown",
      "Never replay a write automatically",
    ],
  },
  "guides/integrations/credentials.md": {
    references: ["../integrations.md"],
    snippets: [
      "Platform login and provider authorization",
      "Credentials versus grants",
      "Personal connections in account chat",
      "GET /accounts/{account_id}/integrations/{integration_name}/connection-status",
      "GET /connections?account_id={account_id}",
      "DELETE /accounts/{account_id}/integrations/{integration_name}/connections/{connection_id}",
      "project_credentials",
      "missing_credentials",
      "VERYFRONT_HOST_ALLOW_LOCAL_INTEGRATION_CREDENTIALS",
      "endUser",
      "connection_generation_id",
    ],
  },
  "guides/integrations/github.md": {
    references: ["../../api-reference/veryfront/integrations.md"],
    snippets: [
      "Connect a GitHub user",
      "https://api.veryfront.com/oauth/callback/github",
      "GITHUB_CLIENT_ID",
      "Verify it worked",
    ],
  },
  "guides/integrations/jira.md": {
    references: ["../../api-reference/veryfront/integrations.md"],
    snippets: [
      "Create a Jira service account",
      "five free service accounts",
      "up to 250",
      "up to 1,000",
      "ATLASSIAN_SERVICE_ACCOUNT_CLIENT_ID",
      "ATLASSIAN_SERVICE_ACCOUNT_CLIENT_SECRET",
      "ATLASSIAN_SERVICE_ACCOUNT_CLOUD_ID",
      "JIRA_SERVICE_PROJECT_KEY",
      "client_credentials",
      "60 minutes",
      "API-token credentials",
      "/_edge/tenant_info",
      "jira__list_projects",
      "Project settings → People",
      "Browse users and groups",
      "Edit Issues + Assign Issues",
      "read:jira-user",
      "Activity/History",
      "/api/auth/jira/callback",
      "offline_access",
      "JIRA_CLOUD_ID",
      "jira__list_sites",
      "company-managed",
      "No browser or Atlassian consent page should open",
      "Verify it worked",
    ],
  },
  "guides/integrations/salesforce.md": {
    references: [
      "../../api-reference/veryfront/integrations.md",
      "../../concepts/salesforce-integration.md",
    ],
    snippets: [
      "Connect a Salesforce user",
      "VERYFRONT_HOST_ADAPTER_INTEGRATIONS=salesforce",
      "SALESFORCE_SERVICE_ACCOUNT_CLIENT_ID",
      "SALESFORCE_SERVICE_ACCOUNT_CLIENT_SECRET",
      "SALESFORCE_SERVICE_ACCOUNT_LOGIN_URL",
      "createLocalIntegrationToolSource",
      "Create an External Client App",
      "Verify it worked",
    ],
  },
  "guides/runs.md": {
    references: ["../api-reference/veryfront/runs.md"],
    snippets: [
      "createRunsClient",
      "task:knowledge-ingest",
      "eval:deep-research",
      "runs.events",
    ],
  },
  "guides/run-input-output.md": {
    references: ["../api-reference/veryfront/runs.md"],
    snippets: [
      "INPUT_VALIDATION_FAILED",
      "schema_violation",
      "input_schema_sha256",
      "output_schema_sha256",
      "JSON.stringify",
    ],
  },
  "guides/mcp-server.md": {
    references: [
      "../api-reference/veryfront/mcp.md",
      "../api-reference/veryfront/tool.md",
      "../api-reference/veryfront/prompt.md",
      "../api-reference/veryfront/resource.md",
    ],
    snippets: ["createMCPServer", "MCP-Session-Id", "tools/list"],
  },
  "guides/memory-and-streaming.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/chat.md",
    ],
    snippets: ["memory", "createAgUiHandler", "useChat"],
  },
  "guides/middleware.md": {
    references: ["../api-reference/veryfront/middleware.md"],
    snippets: [
      "MiddlewarePipeline",
      "Application authorization",
      "401",
      "share one quota",
      "keyGenerator",
      "trustProxy",
    ],
  },
  "guides/multi-agent.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/workflow.md",
    ],
    snippets: [
      "Direct local delegation does not require a Veryfront account",
      "agentAsTool",
      "getAgentsAsTools",
      "workflow",
      "agent_researcher",
      "agent_writer",
      'delegates: ["researcher", "writer"]',
    ],
  },
  "guides/oauth.md": {
    references: ["../api-reference/veryfront/oauth.md"],
    snippets: ["createOAuthInitHandler", "getTokens", "OAuthService"],
  },
  "guides/pages-and-routing.md": {
    references: [
      "../api-reference/veryfront/router.md",
      "../api-reference/veryfront/context.md",
      "../api-reference/veryfront/mdx.md",
    ],
    snippets: ["app router", "useRouter", "Link", "MDXProvider"],
  },
  "guides/project-structure.md": {
    references: ["../api-reference/veryfront/index.md"],
    snippets: ["app/", "agents/", "tools/"],
  },
  "guides/project-knowledge.md": {
    references: ["../api-reference/veryfront/knowledge.md"],
    snippets: [
      "knowledge",
      "createSearchKnowledgeTool",
      'mode: "browse"',
      "release-backed content",
      "lookup_target",
      "page_info.next",
    ],
  },
  "guides/project-metrics.md": {
    references: ["../api-reference/veryfront/observability.md"],
    snippets: [
      "veryfront/metrics",
      "metrics.counter",
      "metrics.histogram",
      "metrics.gauge",
      "vf_eval_result_total",
      "project_id",
      "Langfuse",
      "LangSmith",
      "Braintrust",
      "Record metrics in project code or a typed project tool",
    ],
  },
  "guides/runtime-dashboards.md": {
    references: ["./project-metrics.md", "./eval-reporting.md"],
    snippets: [
      "OTEL_TRACES_ENABLED=true",
      "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
      "workflow.run_id",
      "quantile_over_time(duration, .95)",
      "setActiveSpanAttributes",
      "work_item_total",
      "Langfuse",
    ],
    verificationHeading: "## Verify the dashboard",
  },
  "getting-started/installation.md": {
    references: [],
    snippets: [
      "npm install veryfront",
      "deno add npm:veryfront",
      "npm create veryfront",
      "npm install -g veryfront",
      "npx veryfront@latest",
      "veryfront install --target agents",
    ],
  },
  "getting-started/create-agent.md": {
    references: [
      "./installation.md",
      "./create-project.md",
      "./create-api.md",
    ],
    snippets: [
      "agents/assistant.ts",
      'import { agent } from "veryfront/agent"',
      "Define the agent",
    ],
  },
  "guides/providers.md": {
    references: [
      "../api-reference/veryfront/provider.md",
      "../api-reference/veryfront/embedding.md",
    ],
    snippets: ["provider/model", "OPENAI_API_KEY", "registerModelProvider"],
  },
  "getting-started/add-to-existing-project.md": {
    references: [
      "./create-project.md",
      "./installation.md",
      "./create-agent.md",
      "./create-api.md",
      "./create-frontend.md",
      "../guides/providers.md",
    ],
    snippets: [
      "npm install veryfront",
      '"extends": "veryfront/tsconfig.json"',
      '"moduleResolution": "bundler"',
      '"jsx": "react-jsx"',
      '"skipLibCheck": true',
      '"noEmit": true',
      "@types/mdx",
      "// app/page.tsx",
      "npx veryfront dev",
    ],
  },
  "getting-started/create-project.md": {
    references: ["./installation.md", "./create-agent.md"],
    snippets: [
      "veryfront init test-app",
      "npm create veryfront",
      "deno init --npm veryfront",
      "veryfront generate auth <provider>",
      "veryfront dev",
      "ai-agent",
      "minimal",
    ],
  },
  "getting-started/create-api.md": {
    references: [
      "./create-agent.md",
      "../guides/providers.md",
      "../guides/api-routes.md",
    ],
    snippets: [
      "app/api/ag-ui/route.ts",
      'createAgUiHandler("assistant")',
      "curl -N -X POST",
      "/api/ag-ui",
      "data:` lines",
      "veryfront dev",
    ],
  },
  "getting-started/create-frontend.md": {
    references: [
      "./create-api.md",
      "../guides/chat-ui.md",
    ],
    snippets: [
      "app/page.tsx",
      'import { Chat, useChat } from "veryfront/chat"',
      "useChat()",
      "<Chat",
    ],
  },
  "getting-started/deploy-project.md": {
    references: [
      "./cloud-quickstart.md",
      "../guides/configuration.md",
      "../guides/cloud-environment-access.md",
      "../guides/deploying.md",
    ],
    snippets: [
      "veryfront login",
      "npx veryfront@latest push",
      "npx veryfront@latest deploy",
      "prints the environment URL",
      "open --site",
      "Anyone with the link",
    ],
  },
  "guides/move-studio-changes-to-git.md": {
    references: [
      "../api-reference/veryfront/cli.md",
      "./configuration.md",
      "./deploy-from-ci.md",
    ],
    snippets: [
      "immutable release",
      "veryfront pull --release",
      "--prune --dry-run",
      "BASE_GIT_SHA",
      "git switch --create",
      "gh pr create",
      "does not perform a three-way merge",
      "git merge origin/main",
      "Resolve conflicts in Git",
      "git push --set-upstream origin HEAD",
    ],
  },
  "guides/sandbox.md": {
    references: [
      "../api-reference/veryfront/sandbox.md",
      "../api-reference/veryfront/fs.md",
    ],
    snippets: ["Sandbox.create", "runCommand", "sandbox.close"],
  },
  "guides/security-headers.md": {
    references: [],
    snippets: [
      "max-age=31536000; includeSubDomains",
      "security.csp",
      "fonts.googleapis.com",
      "fonts.gstatic.com",
      "styleSrc",
      "fontSrc",
      "VERYFRONT_CSP",
    ],
  },
  "guides/csrf-requests.md": {
    references: ["/code/guides/security-headers"],
    snippets: [
      "__Host-vf_csrf",
      "x-csrf-token",
      "csrfMutationHeaders",
      "veryfront/index.client",
      "excludePaths",
      "csrf: false",
    ],
  },
  "guides/skills.md": {
    references: [
      "../api-reference/veryfront/agent.md",
      "../api-reference/veryfront/skill.md",
    ],
    snippets: [
      "SKILL.md",
      "allowed_tools",
      "veryfront skills validate",
      "Hosted chat providers use nested `veryfront__load_skill` input",
      "Local agent runtimes use flat load input",
      '`veryfront__load_skill({ skillId: "<SKILL_ID>" })`',
      "Standalone project runtime consumers can page the authorized inventory",
      "`veryfront__load_skill({})`",
      "`veryfront__load_skill({ cursor: <CURSOR> })`",
      '`veryfront__load_skill_reference({ skillId: "<SKILL_ID>", reference: "<PATH>" })`',
    ],
  },
  "guides/storybook-ui-workbench.md": {
    references: [],
    snippets: [
      "deno task storybook",
      "deno task build:storybook",
      "deno task storybook:check",
      "veryfront/chat",
    ],
  },
  "guides/tasks.md": {
    references: ["../api-reference/veryfront/runs.md"],
    snippets: [
      "veryfront task sync-data",
      "schedulable",
      "VeryfrontRunsClient",
    ],
  },
  "guides/tools.md": {
    references: ["../api-reference/veryfront/tool.md"],
    snippets: [
      "tool",
      "inputSchema",
      "getTool",
      "The agent runtime waits for approval",
      "the API independently checks",
      'approvers: [role("admin")], summary: "Transfer {amount} EUR"',
      'tools: ["transfer_*", "payments__*"], approvers: [role("admin")]',
      'destructive: true, approvers: [role("admin"), role("owner")]',
    ],
  },
  "guides/workflows.md": {
    references: ["../api-reference/veryfront/workflow.md"],
    snippets: ["workflow", "parallel", "waitForApproval"],
  },
  "guides/workflows-advanced.md": {
    references: ["../api-reference/veryfront/workflow.md"],
    snippets: ["workflow-loops", "blobStorage", "workflow-ui"],
  },
  "guides/workflow-loops.md": {
    references: ["/code/guides/workflows"],
    snippets: ["loop", "doWhile", "times", "map"],
  },
  "guides/workflow-ui.md": {
    references: ["/code/guides/workflows"],
    snippets: [
      "useWorkflow",
      "useWorkflowStart",
    ],
  },
  "guides/approvals-self-hosted.md": {
    references: [],
    snippets: [
      "The agent runtime enforces approval in your process",
      "createWorkflowApprovalGate",
      "requestToolApproval",
      "resolveApprovers",
      "PERMISSION_DENIED",
      "not_approved",
    ],
  },
  "guides/workflow-retention.md": {
    references: [],
    snippets: [
      "reapTerminalRuns",
      "Waiting and active runs",
      "cutoff is exclusive",
    ],
    verificationHeading: "## Verify the sweep",
  },
  "guides/eval-comparison.md": {
    references: ["/code/guides/evals"],
    snippets: [
      "missing USD values as `-`",
      "baselineModel",
      "candidateModels",
      "comparison.json",
      "Use `costCredits` for credits-only gateway runs",
      "reject `costUsd` and retired customer",
      "set thresholds in credits",
    ],
    verificationHeading: "## Verify the comparison",
  },
  "guides/eval-reporting.md": {
    references: ["/code/guides/evals"],
    snippets: ["runEval", "export", "redacted"],
    verificationHeading: "## Verify the export",
  },
};

describe("published guide contracts", () => {
  it("has one contract for every published guide", async () => {
    const guideFiles = await listPublishedGuideFiles();
    assertEquals(Object.keys(GUIDE_CONTRACTS).sort(), guideFiles);
  });

  for (const [filename, contract] of Object.entries(GUIDE_CONTRACTS)) {
    it(`${filename} keeps its guide contract`, async () => {
      const guide = await readPublishedGuide(filename);

      // Link validity is covered by scripts/lint/check-doc-links.ts. Keep
      // these contracts focused on each page's core content.
      for (const snippet of contract.snippets) {
        assertStringIncludes(guide, snippet);
      }

      if (
        !CONCEPT_FILES.has(filename) &&
        filename !== "getting-started/index.md" &&
        filename !== "guides/index.md" &&
        // A generated lookup table of error slugs, not a procedure to follow.
        filename !== "guides/errors.md" &&
        filename !== "getting-started/installation.md"
      ) {
        assertStringIncludes(
          guide,
          contract.verificationHeading ?? "## Verify it worked",
        );
      }

      if (filename === "getting-started/installation.md") {
        assertStringIncludes(guide, "## Verify the CLI");
      }
    });
  }
});

describe("Connect-runtime worker admission", () => {
  it("persists the prompt as a user message before worker admission", async () => {
    const guide = await readPublishedGuide("guides/connect-runtime.md");
    const prompt = guide.indexOf('  const prompt = "');
    const admission = guide.indexOf(
      'const accepted = await api<{ id: string }>("/runs"',
    );
    const beforeAdmission = guide.slice(prompt, admission);
    assertStringIncludes(
      beforeAdmission,
      'await conversation.createMessage({ parts: [{ type: "text", text: prompt }] });',
    );
  });
});

describe("integration credentials guide GraphQL reference", () => {
  for (
    const [label, document, error] of [
      ["removed order argument", 'query { integrationTools(order: "asc") { total } }', "order"],
      ["removed next cursor", "query { integrationTools { pageInfo { next } } }", "next"],
    ]
  ) {
    it(`rejects the ${label} against the API snapshot`, async () => {
      const snapshot = JSON.parse(
        await Deno.readTextFile(
          new URL("../../scripts/docs/fixtures/integrations-graphql-schema.json", import.meta.url),
        ),
      ) as GraphqlSchemaSnapshot;
      assertStringIncludes(validateGraphqlOperation(document!, snapshot).join("\n"), error!);
    });
  }

  it("names a tool schema operation that the GraphQL schema snapshot serves", async () => {
    const root = new URL("../../", import.meta.url);
    const snapshot = JSON.parse(
      await Deno.readTextFile(
        new URL("scripts/docs/fixtures/integrations-graphql-schema.json", root),
      ),
    ) as GraphqlSchemaSnapshot;
    const guide = await Deno.readTextFile(
      new URL("docs/guides/integrations/credentials.md", root),
    );
    const row = guide.split("\n").find((line) => line.startsWith("| GraphQL "));
    const cell = row?.split("|").at(-2) ?? "";
    const [field, property] = [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    assertEquals([field, property], ["integrationTools", "inputSchema"]);

    const query = `query Tools($projectReference: String, $integration: String) {
  ${field}(projectReference: $projectReference, integration: $integration) {
    tools { name description ${property} }
    total
    pageInfo { endCursor }
  }
}`;
    assertEquals(validateGraphqlOperation(query, snapshot), []);
  });
});
