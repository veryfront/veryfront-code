import "#veryfront/schemas/_test-setup.ts";
import { printServeReady } from "../../../cli/commands/serve/command.ts";
import { createAgUiHandler } from "#veryfront/agent/ag-ui/handler.ts";
import type { Agent } from "#veryfront/agent/types.ts";
import { deleteEnv, setEnv } from "#veryfront/compat/process.ts";
import { createError, toError } from "#veryfront/errors/veryfront-error.ts";
import { runWithVeryfrontCloudContext } from "#veryfront/provider/veryfront-cloud/context.ts";
import { assertEquals, assertStringIncludes } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";

function captureStdout(run: () => void): string {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    run();
  } finally {
    console.log = originalLog;
  }
  return lines.join("\n");
}

function createTestAgent(): { agent: Agent } {
  return {
    agent: {
      id: "assistant-1",
      config: {
        id: "assistant-1",
        system: "You are helpful.",
        model: "anthropic/claude-sonnet-4-6",
      } as Agent["config"],
      generate: async () => {
        throw new Error("not used");
      },
      stream: async () => {
        throw new Error("not used");
      },
      respond: async () => new Response("not used"),
      getMemory: () => {
        throw new Error("not used");
      },
      getMemoryStats: async () => ({ totalMessages: 0, estimatedTokens: 0, type: "conversation" }),
      clearMemory: async () => {},
    },
  };
}

describe("serve inference setup diagnostics", () => {
  for (const projectSlug of ["", "configured-project"]) {
    it(`warns about the Cloud project only when missing (${projectSlug || "missing"})`, () => {
      deleteEnv("VERYFRONT_API_TOKEN");
      deleteEnv("VERYFRONT_API_TOKEN_FILE");
      setEnv("VERYFRONT_API_KEY", "synthetic-cloud-key");
      runWithVeryfrontCloudContext({ projectSlug }, () => {
        const output = captureStdout(() => printServeReady({ port: 3000, bindAddress: "0.0.0.0" }));
        assertEquals(output.includes("VERYFRONT_PROJECT_SLUG"), !projectSlug);
        assertEquals(output.includes("synthetic-cloud-key"), false);
        assertEquals(output.includes("configured-project"), false);
      });
    });
  }

  for (const scenario of ["local", "unreadable credential", "replaced trim"]) {
    it(`keeps the ready output safe with ${scenario}`, async () => {
      deleteEnv("VERYFRONT_API_TOKEN");
      deleteEnv("VERYFRONT_API_TOKEN_FILE");
      setEnv("VERYFRONT_API_KEY", "synthetic-cloud-key");
      const tokenFile = scenario === "unreadable credential"
        ? await Deno.makeTempFile()
        : undefined;
      if (tokenFile) {
        await Deno.remove(tokenFile);
        setEnv("VERYFRONT_API_TOKEN_FILE", tokenFile);
      }
      const originalTrim = String.prototype.trim;
      let exposed = false;
      if (scenario === "replaced trim") {
        String.prototype.trim = function () {
          if (String(this) === "synthetic-cloud-key") exposed = true;
          return originalTrim.call(this);
        };
      }
      try {
        runWithVeryfrontCloudContext({
          projectSlug: "",
          serviceLayer: scenario === "local" ? "local" : "",
        }, () => {
          const output = captureStdout(() =>
            printServeReady({ port: 3000, bindAddress: "0.0.0.0" })
          );
          assertStringIncludes(output, "http://localhost:3000");
          assertEquals(output.includes("VERYFRONT_PROJECT_SLUG"), scenario === "replaced trim");
          assertEquals(output.includes("synthetic-cloud-key"), false);
        });
        assertEquals(exposed, false);
      } finally {
        String.prototype.trim = originalTrim;
        deleteEnv("VERYFRONT_API_TOKEN_FILE");
      }
    });
  }
});

describe("AG-UI inference setup diagnostics", () => {
  for (
    const scenario of [
      { name: "missing", projectSlug: "", hint: true },
      { name: "configured", projectSlug: "configured-project", hint: false },
      { name: "local service layer", projectSlug: "", serviceLayer: "local", hint: false },
      { name: "local engine failure", projectSlug: "", errorType: "no_ai_available", hint: false },
      { name: "unreadable credential file", projectSlug: "", tokenFile: true, hint: false },
      { name: "replaced trim", projectSlug: "", replaceTrim: true, hint: true },
    ] as const
  ) {
    it(`names the missing Cloud project only when needed (${scenario.name})`, async () => {
      deleteEnv("VERYFRONT_API_TOKEN");
      deleteEnv("VERYFRONT_API_TOKEN_FILE");
      setEnv("VERYFRONT_API_KEY", "synthetic-cloud-key");
      const tokenFile = "tokenFile" in scenario ? await Deno.makeTempFile() : undefined;
      if (tokenFile) {
        await Deno.remove(tokenFile);
        setEnv("VERYFRONT_API_TOKEN_FILE", tokenFile);
      }
      const originalTrim = String.prototype.trim;
      let exposed = false;
      if ("replaceTrim" in scenario) {
        String.prototype.trim = function () {
          if (String(this) === "synthetic-cloud-key") exposed = true;
          return originalTrim.call(this);
        };
      }
      try {
        await runWithVeryfrontCloudContext(
          {
            projectSlug: scenario.projectSlug,
            serviceLayer: "serviceLayer" in scenario ? scenario.serviceLayer : "",
          },
          async () => {
            const testAgent = createTestAgent();
            testAgent.agent.stream = async () => {
              throw toError(createError({
                type: "errorType" in scenario ? scenario.errorType : "config",
                message: "OPENAI_API_KEY not set",
              }));
            };
            const response = await createAgUiHandler({ agent: testAgent.agent })(
              new Request("http://localhost/api/ag-ui", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  messages: [{
                    id: "msg-1",
                    role: "user",
                    parts: [{ type: "text", text: "hello" }],
                  }],
                }),
              }),
            );
            assertEquals(response.status, 503);
            const body = await response.json();
            assertEquals(
              body.code,
              "errorType" in scenario ? "NO_AI_AVAILABLE" : "NO_MODEL_CREDENTIALS",
            );
            assertEquals(body.error.includes("VERYFRONT_PROJECT_SLUG"), scenario.hint);
            assertEquals(body.guidance, scenario.hint ? [body.error] : undefined);
            assertEquals(body.error.includes("synthetic-cloud-key"), false);
            assertEquals(body.error.includes("configured-project"), false);
          },
        );
        assertEquals(exposed, false);
      } finally {
        String.prototype.trim = originalTrim;
        deleteEnv("VERYFRONT_API_TOKEN_FILE");
      }
    });
  }
});
