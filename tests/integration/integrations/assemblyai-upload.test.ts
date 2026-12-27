import { describe, it } from "#veryfront/testing/bdd.ts";
import { assert, assertEquals } from "#veryfront/testing/assert.ts";
import "#veryfront/schemas/_test-setup.ts";
import { connectors } from "#veryfront/integrations/_data.ts";

const TOOL_ID = "assemblyai__upload_file";

// AssemblyAI is experimental, so the visible catalog hides it; read the generated one.
function uploadTool() {
  const assemblyai = connectors.find((connector) => connector.name === "assemblyai");
  return assemblyai?.tools.find((tool) => tool.id === TOOL_ID);
}

// Raw-body tools run in the API executor, which sends the base64-decoded
// field as the request body with the endpoint's contentType. The local
// executor refuses raw bodies, so this pins the catalog contract it reads.
describe("AssemblyAI file upload", () => {
  it("uploads the decoded file as a raw octet-stream body to POST /v2/upload", () => {
    const tool = uploadTool();
    assert(tool?.endpoint, `${TOOL_ID} is missing from the generated AssemblyAI catalog`);
    assertEquals(tool.requiresWrite, true);
    assertEquals(tool.endpoint.method, "POST");
    assertEquals(tool.endpoint.url, "https://api.assemblyai.com/v2/upload");
    assertEquals(tool.endpoint.bodyMode, "raw");
    assertEquals(tool.endpoint.contentType, "application/octet-stream");
    assertEquals(Object.keys(tool.endpoint.body ?? {}), ["content"]);
    assertEquals(tool.endpoint.body?.content?.encoding, "base64");
    assertEquals(tool.endpoint.body?.content?.required, true);
    assertEquals(tool.endpoint.params, undefined);
  });
});
