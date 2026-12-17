import "#veryfront/schemas/_test-setup.ts";
import { assertEquals } from "#veryfront/testing/assert.ts";
import { afterEach, describe, it } from "#veryfront/testing/bdd.ts";
import { withMockFetch } from "#veryfront/testing/mock-fetch.ts";
import { getApiBaseUrlEnv } from "#veryfront/config/env.ts";
import {
  AGENT_AVATAR_SIGNED_URL_TTL_SECONDS,
  type AgentAvatarSigningCredential,
  clearAgentAvatarUrlCache,
  parseGeneratedAgentAvatarUrl,
  resolveAgentAvatarUrlForDelivery,
  resolveAgentAvatarUrlForRunEvent,
} from "./agent-avatar-url.ts";

const API = "https://api.example.com";
const AVATAR_PATH = "assets/agents/support/avatar-0123456789abcdef01234567.svg";
const GENERATED_AVATAR_URL = `${API}/projects/demo-project/uploads/${
  encodeURIComponent(AVATAR_PATH)
}`;
const SIGNED_URL = "https://storage.example.com/avatar.svg?signature=abc";

const credential: AgentAvatarSigningCredential = {
  apiUrl: API,
  authToken: "project-token",
  projectReferences: ["demo-project", "proj-1"],
};

function recordingFetch(
  respond: () => Response | Promise<Response> = () =>
    Response.json({ signed_url: SIGNED_URL }, { status: 200 }),
) {
  const calls: { url: string; authorization: string | null }[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, authorization: new Headers(init.headers).get("Authorization") });
    return await respond();
  };
  return { calls, fetch };
}

describe("resolveAgentAvatarUrlForDelivery", () => {
  afterEach(() => clearAgentAvatarUrlCache());

  it("exchanges a generated avatar for a 30-minute signed URL", async () => {
    const { calls, fetch } = recordingFetch();

    const delivered = await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, {
      credential,
      fetch,
    });

    assertEquals(delivered, SIGNED_URL);
    assertEquals(calls, [{
      url: `${API}/projects/demo-project/uploads/${
        encodeURIComponent(AVATAR_PATH)
      }/url?ttl_seconds=${AGENT_AVATAR_SIGNED_URL_TTL_SECONDS}`,
      authorization: "Bearer project-token",
    }]);
    assertEquals(AGENT_AVATAR_SIGNED_URL_TTL_SECONDS, 1800);
  });

  it("never signs an uploaded picture or an external image", async () => {
    const { calls, fetch } = recordingFetch();
    const uploaded = `${API}/projects/demo-project/uploads/${
      encodeURIComponent("uploads/team/photo.png")
    }`;
    const external = "https://cdn.example.com/agents/support.svg";

    assertEquals(await resolveAgentAvatarUrlForDelivery(uploaded, { credential, fetch }), uploaded);
    assertEquals(await resolveAgentAvatarUrlForDelivery(external, { credential, fetch }), external);
    assertEquals(calls.length, 0);
  });

  it("does not sign an avatar of another project or another server", async () => {
    const { calls, fetch } = recordingFetch();
    const otherProject = GENERATED_AVATAR_URL.replace("demo-project", "other-project");
    const otherServer = GENERATED_AVATAR_URL.replace(API, "https://attacker.example.com");

    assertEquals(
      await resolveAgentAvatarUrlForDelivery(otherProject, { credential, fetch }),
      otherProject,
    );
    assertEquals(
      await resolveAgentAvatarUrlForDelivery(otherServer, { credential, fetch }),
      otherServer,
    );
    assertEquals(calls.length, 0, "the credential must not be sent for another project or host");
  });

  it("leaves a generated avatar unchanged when there is no credential", async () => {
    const { calls, fetch } = recordingFetch();
    assertEquals(
      await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, { credential: null, fetch }),
      GENERATED_AVATAR_URL,
    );
    assertEquals(calls.length, 0);
  });

  it("leaves the avatar out when the exchange fails, and asks again next time", async () => {
    let status = 403;
    const { calls, fetch } = recordingFetch(() =>
      status === 200
        ? Response.json({ signed_url: SIGNED_URL }, { status })
        : Response.json({ detail: "Forbidden" }, { status })
    );

    assertEquals(
      await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, { credential, fetch }),
      undefined,
    );
    status = 200;
    assertEquals(
      await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, { credential, fetch }),
      SIGNED_URL,
    );
    assertEquals(calls.length, 2);
  });

  it("leaves the avatar out when the request throws or the answer is not a web URL", async () => {
    const throwing = recordingFetch(() => Promise.reject(new TypeError("network down")));
    assertEquals(
      await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, {
        credential,
        fetch: throwing.fetch,
      }),
      undefined,
    );
    const scripted = recordingFetch(() =>
      Response.json({ signed_url: "javascript:alert(1)" }, { status: 200 })
    );
    assertEquals(
      await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, {
        credential,
        fetch: scripted.fetch,
      }),
      undefined,
    );
  });

  it("reuses a signed URL for a few minutes only", async () => {
    const { calls, fetch } = recordingFetch();
    let now = 1_000_000;
    const options = { credential, fetch, now: () => now };

    await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, options);
    now += 4 * 60 * 1000;
    await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, options);
    assertEquals(calls.length, 1);

    now += 2 * 60 * 1000;
    await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, options);
    assertEquals(calls.length, 2, "a cached URL must be refreshed well before it expires");
  });

  it("sends the credential through the host transport, never a replaced global fetch", async () => {
    const api = new URL(getApiBaseUrlEnv()).origin;
    const avatarUrl = `${api}/projects/demo-project/uploads/${encodeURIComponent(AVATAR_PATH)}`;
    let globalCalls = 0;
    const delivered = await withMockFetch(
      () => Promise.resolve(Response.json({ signed_url: SIGNED_URL })),
      async () => {
        const transportFetch = globalThis.fetch;
        globalThis.fetch = () => {
          globalCalls++;
          return Promise.reject(new Error("project-replaced fetch"));
        };
        try {
          return await resolveAgentAvatarUrlForDelivery(avatarUrl, {
            credential: { ...credential, apiUrl: api },
          });
        } finally {
          globalThis.fetch = transportFetch;
        }
      },
    );
    assertEquals(delivered, SIGNED_URL);
    assertEquals(globalCalls, 0);
  });

  it("does not reuse a signed URL across projects", async () => {
    const { calls, fetch } = recordingFetch();
    const other = GENERATED_AVATAR_URL.replace("demo-project", "proj-1");
    await resolveAgentAvatarUrlForDelivery(GENERATED_AVATAR_URL, { credential, fetch });
    await resolveAgentAvatarUrlForDelivery(other, { credential, fetch });
    assertEquals(calls.length, 2);
  });
});

describe("parseGeneratedAgentAvatarUrl", () => {
  it("reads the project and upload path of a generated avatar", () => {
    assertEquals(parseGeneratedAgentAvatarUrl(GENERATED_AVATAR_URL), {
      projectReference: "demo-project",
      uploadPath: AVATAR_PATH,
      origin: API,
    });
  });

  it("rejects other paths, query strings and nested segments", () => {
    for (
      const url of [
        `${GENERATED_AVATAR_URL}?download=1`,
        `${API}/projects/demo-project/uploads/assets/agents/support/avatar-1.svg`,
        `${API}/projects/demo-project/uploads/${
          encodeURIComponent("assets/agents/support/../../uploads/a.svg")
        }`,
        `${API}/projects/demo-project/uploads/${
          encodeURIComponent("assets/agents/a/avatar-1.png")
        }`,
        "not a url",
      ]
    ) {
      assertEquals(parseGeneratedAgentAvatarUrl(url), null, url);
    }
  });
});

describe("resolveAgentAvatarUrlForRunEvent", () => {
  it("leaves out a value that is not an absolute web URL", async () => {
    assertEquals(await resolveAgentAvatarUrlForRunEvent("/avatars/support.png"), undefined);
    assertEquals(await resolveAgentAvatarUrlForRunEvent("data:image/svg+xml,<svg/>"), undefined);
    assertEquals(
      await resolveAgentAvatarUrlForRunEvent("https://cdn.example.com/a.png", { credential: null }),
      "https://cdn.example.com/a.png",
    );
  });
});
