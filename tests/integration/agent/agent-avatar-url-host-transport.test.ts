import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import {
  replaceAmbientFetchForFaultInjection,
  withMockFetch,
} from "#veryfront/testing/mock-fetch.ts";
import { getApiBaseUrlEnv } from "#veryfront/config/env.ts";
import {
  clearAgentAvatarUrlCache,
  resolveAgentAvatarUrlForDelivery,
} from "#veryfront/agent/runtime/agent-avatar-url.ts";

const AVATAR_PATH = "assets/agents/support/avatar-0123456789abcdef01234567.svg";
const SIGNED_URL = "https://storage.example.com/avatar.svg?signature=abc";

it("signs a generated avatar through the host transport, never a replaced global fetch", async () => {
  clearAgentAvatarUrlCache();
  const api = new URL(getApiBaseUrlEnv()).origin;
  const avatarUrl = `${api}/projects/demo-project/uploads/${encodeURIComponent(AVATAR_PATH)}`;
  let globalCalls = 0;
  const delivered = await withMockFetch(
    () => Promise.resolve(Response.json({ signed_url: SIGNED_URL })),
    async () => {
      // Project code running in the process can replace the global; the host
      // transport stays the mock above.
      const restoreAmbientFetch = replaceAmbientFetchForFaultInjection(() => {
        globalCalls++;
        return Promise.reject(new Error("project-replaced fetch"));
      });
      try {
        return await resolveAgentAvatarUrlForDelivery(avatarUrl, {
          credential: {
            apiUrl: api,
            authToken: "project-token",
            projectReferences: ["demo-project"],
          },
        });
      } finally {
        restoreAmbientFetch();
      }
    },
  );
  clearAgentAvatarUrlCache();

  assertEquals(delivered, SIGNED_URL);
  assertEquals(globalCalls, 0, "the credential must never reach a replaced global fetch");
});
