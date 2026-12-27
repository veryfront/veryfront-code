import "#veryfront/schemas/_test-setup.ts";
import {
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { makeTempDir } from "#veryfront/testing/deno-compat.ts";
import { VeryfrontError } from "veryfront/errors";
import {
  buildRemoteFileUrl,
  deleteRemoteFile,
  filesCommand,
  getRemoteFile,
  listRemoteFiles,
  putRemoteFileFromLocal,
} from "./command.ts";
import type { ApiClient, ApiReadOptions } from "#cli/shared/config";
import type { ParsedArgs } from "#cli/shared/types";

function createMockClient(overrides: {
  get?: (path: string, params?: Record<string, string>) => Promise<unknown>;
  put?: (path: string, body?: unknown, options?: ApiReadOptions) => Promise<unknown>;
  delete?: (path: string) => Promise<unknown>;
} = {}): ApiClient {
  return {
    get: async <T>(path: string, params?: Record<string, string>): Promise<T> => {
      const result = await (overrides.get?.(path, params) ?? Promise.resolve({ data: [] }));
      return result as T;
    },
    post: <T>(): Promise<T> => Promise.resolve({} as T),
    put: async <T>(path: string, body?: unknown, options?: ApiReadOptions): Promise<T> => {
      const result = await (overrides.put?.(path, body, options) ?? Promise.resolve({ path }));
      return result as T;
    },
    patch: <T>(): Promise<T> => Promise.resolve({} as T),
    delete: async <T>(path: string): Promise<T> => {
      const result = await (overrides.delete?.(path) ?? Promise.resolve({}));
      return result as T;
    },
  };
}

describe("buildRemoteFileUrl", () => {
  it("encodes project file paths", () => {
    assertEquals(
      buildRemoteFileUrl("my-project", "knowledge/contracts/q1-report.md"),
      "/projects/my-project/files/knowledge%2Fcontracts%2Fq1-report.md",
    );
  });

  it("rejects traversal attempts as invalid-argument usage errors", () => {
    const error = assertThrows(
      () => buildRemoteFileUrl("my-project", "../secrets.txt"),
      VeryfrontError,
      "Invalid remote file path",
    );
    assertInstanceOf(error, VeryfrontError);
    assertEquals(error.slug, "invalid-argument");
  });
});

describe("listRemoteFiles", () => {
  it("lists remote files and filters by prefix when requested", async () => {
    const client = createMockClient({
      get: () =>
        Promise.resolve({
          data: [
            { path: "knowledge/q1.md", size: 10, type: "file", created_at: "", updated_at: "" },
            { path: "src/index.ts", size: 10, type: "file", created_at: "", updated_at: "" },
          ],
          page_info: { next: null },
        }),
    });

    const files = await listRemoteFiles(client, "my-project", { path: "knowledge/" });

    assertEquals(files.map((file: { path: string }) => file.path), ["knowledge/q1.md"]);
  });
});

describe("getRemoteFile", () => {
  it("reads remote file content from the project files API", async () => {
    let capturedPath = "";
    const client = createMockClient({
      get: (path) => {
        capturedPath = path;
        return Promise.resolve({ path: "knowledge/q1.md", content: "# Q1\n", size: 5 });
      },
    });

    const content = await getRemoteFile(client, "my-project", "knowledge/q1.md");

    assertEquals(capturedPath, "/projects/my-project/files/knowledge%2Fq1.md");
    assertEquals(content, "# Q1\n");
  });
});

describe("putRemoteFileFromLocal", () => {
  it("reads a local file and uploads it to the project files API", async () => {
    let capturedPath = "";
    let capturedBody: unknown = null;
    const tempDir = await makeTempDir();
    const localPath = `${tempDir}/q1-report.md`;

    await Deno.writeTextFile(localPath, "# Q1 Report\n");

    try {
      const client = createMockClient({
        put: (path, body) => {
          capturedPath = path;
          capturedBody = body;
          return Promise.resolve({
            path: "knowledge/q1-report.md",
            file_id: "file-1",
            version_id: "version-1",
            checksum: "checksum-1",
          });
        },
      });

      const result = await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/q1-report.md",
        localPath,
      );

      assertEquals(capturedPath, "/projects/my-project/files/knowledge%2Fq1-report.md");
      assertEquals(capturedBody, { content: "# Q1 Report\n" });
      assertEquals(result, {
        path: "knowledge/q1-report.md",
        file_id: "file-1",
        version_id: "version-1",
        checksum: "checksum-1",
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
  it("reads the file ID from either name the API uses for it", async () => {
    const tempDir = await makeTempDir();
    const localPath = `${tempDir}/note.md`;
    await Deno.writeTextFile(localPath, "# Note\n");
    try {
      for (const answer of [{ id: "file-1" }, { file_id: "file-1" }]) {
        const client = createMockClient({
          put: () => Promise.resolve({ path: "knowledge/note.md", ...answer }),
        });
        const result = await putRemoteFileFromLocal(
          client,
          "my-project",
          "knowledge/note.md",
          localPath,
        );
        assertEquals(result, { path: "knowledge/note.md", file_id: "file-1" });
      }
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("sends create-only and update-only guards without automatic retries", async () => {
    const tempDir = await makeTempDir();
    const localPath = `${tempDir}/proof.md`;
    await Deno.writeTextFile(localPath, "# Proof\n");
    const calls: Array<{ body: unknown; options?: ApiReadOptions }> = [];
    try {
      const unsupportedGuard = new Error("Unrecognized key: required_version_id");
      const client = createMockClient({
        put: (_path, body, options) => {
          calls.push({ body, options });
          if (calls.length === 2) return Promise.reject(unsupportedGuard);
          return Promise.resolve({ path: "knowledge/proof.md" });
        },
      });
      await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/proof.md",
        localPath,
        undefined,
        undefined,
        undefined,
        { absent: true },
      );
      const error = await assertRejects(() =>
        putRemoteFileFromLocal(
          client,
          "my-project",
          "knowledge/proof.md",
          localPath,
          undefined,
          undefined,
          undefined,
          { versionId: "v-1" },
        )
      );
      assertEquals(error, unsupportedGuard);

      assertEquals(calls, [
        {
          body: { content: "# Proof\n", expected_absent: true },
          options: { retryPolicy: "none" },
        },
        {
          body: { content: "# Proof\n", required_version_id: "v-1" },
          options: { retryPolicy: "none" },
        },
      ]);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("rejects an empty explicit branch before reading or uploading", async () => {
    let writes = 0;
    const client = createMockClient({
      put: () => {
        writes++;
        return Promise.resolve({});
      },
    });
    await assertRejects(
      () =>
        putRemoteFileFromLocal(
          client,
          "my-project",
          "knowledge/proof.md",
          "/missing/proof.md",
          undefined,
          { branch: "" },
        ),
      VeryfrontError,
    );
    assertEquals(writes, 0);
  });

  it("uploads durable metadata when provided", async () => {
    let capturedBody: unknown = null;
    const tempDir = await makeTempDir();
    const localPath = `${tempDir}/proof.md`;
    await Deno.writeTextFile(localPath, "# Proof\n");
    try {
      const client = createMockClient({
        put: (_path, body) => {
          capturedBody = body;
          return Promise.resolve({ path: "knowledge/proof.md" });
        },
      });

      await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/proof.md",
        localPath,
        undefined,
        undefined,
        { _veryfront: { okf: { bundle_root_path: "knowledge/imports/acme" } } },
      );

      assertEquals(capturedBody, {
        content: "# Proof\n",
        metadata: { _veryfront: { okf: { bundle_root_path: "knowledge/imports/acme" } } },
      });
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });

  it("encodes branch names as canonical ref selectors", async () => {
    assertEquals(
      buildRemoteFileUrl("my-project", "knowledge/proof.md", {
        branch: "chore/context-knowledge-proof-20261007",
      }),
      "/projects/my-project/files/knowledge%2Fproof.md?ref=branch%3Achore%2Fcontext-knowledge-proof-20261007",
    );
  });

  it("uploads to the explicit branch ref without changing omitted-branch behavior", async () => {
    const tempDir = await makeTempDir();
    const localPath = `${tempDir}/proof.md`;
    await Deno.writeTextFile(localPath, "Branch proof");
    const paths: string[] = [];
    try {
      const client = createMockClient({
        put: (url) => {
          paths.push(url);
          return Promise.resolve({});
        },
      });
      await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/proof.md",
        localPath,
      );
      await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/proof.md",
        localPath,
        undefined,
        { branch: "branch&ref=main" },
      );
      const controller = new AbortController();
      await putRemoteFileFromLocal(
        client,
        "my-project",
        "knowledge/proof.md",
        localPath,
        controller.signal,
        { branchId: "legacy-branch-id" },
      );
      assertEquals(paths, [
        "/projects/my-project/files/knowledge%2Fproof.md",
        "/projects/my-project/files/knowledge%2Fproof.md?ref=branch%3Abranch%26ref%3Dmain",
        "/projects/my-project/files/knowledge%2Fproof.md?branch_id=legacy-branch-id",
      ]);
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
});

describe("deleteRemoteFile", () => {
  it("deletes a remote project file", async () => {
    let capturedPath = "";
    const client = createMockClient({
      delete: (path) => {
        capturedPath = path;
        return Promise.resolve({});
      },
    });

    await deleteRemoteFile(client, "my-project", "knowledge/q1-report.md");

    assertEquals(capturedPath, "/projects/my-project/files/knowledge%2Fq1-report.md");
  });

  it("guards a delete with the branch and the expected version", async () => {
    const paths: string[] = [];
    const client = createMockClient({
      delete: (path) => {
        paths.push(path);
        return Promise.resolve({});
      },
    });
    const version = "6f1a1d1e-0000-4000-8000-000000000001";

    // The expected version is appended beside a selector and alone without one,
    // so the content API answers 409 instead of deleting a newer write.
    await deleteRemoteFile(client, "my-project", "knowledge/q1.md", { branch: "next" }, {
      versionId: version,
    });
    await deleteRemoteFile(client, "my-project", "knowledge/q1.md", undefined, {
      versionId: version,
    });

    assertEquals(paths, [
      `/projects/my-project/files/knowledge%2Fq1.md?ref=branch%3Anext&expected_version_id=${version}`,
      `/projects/my-project/files/knowledge%2Fq1.md?expected_version_id=${version}`,
    ]);
  });
});

describe("filesCommand", () => {
  it("rejects unusable subcommand arguments as invalid-argument usage errors", async () => {
    const cases: Array<[ParsedArgs, string]> = [
      [{ _: ["files", "get"] }, "Invalid files get arguments:"],
      [{ _: ["files", "put"] }, "Invalid files put arguments:"],
      [{ _: ["files", "delete"] }, "Invalid files delete arguments:"],
    ];
    for (const [args, expectedDetail] of cases) {
      const error = await assertRejects(
        () => filesCommand(args),
        VeryfrontError,
        expectedDetail,
      );
      assertInstanceOf(error, VeryfrontError);
      assertEquals(error.slug, "invalid-argument");
    }
  });
});
