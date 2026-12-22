import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { downloadKnowledgeUpload } from "./command-helpers.ts";
import { collectKnowledgeSources } from "./command.ts";
import { createDownloadUploadsStub, createMockClient } from "./command.test-helpers.ts";

function notFound(uploadPath: string): Error & { status: number } {
  return Object.assign(new Error(`File ${uploadPath} not found`), { status: 404 });
}

function createDownload(stored: string[], calls: string[]) {
  return (uploadPath: string) => {
    calls.push(uploadPath);
    if (!stored.includes(uploadPath)) return Promise.reject(notFound(uploadPath));
    return Promise.resolve({ uploadPath, localPath: `/workspace/.uploads/${uploadPath}` });
  };
}

describe("downloadKnowledgeUpload", () => {
  it("resolves uploads/<path> to the upload stored at <path>", async () => {
    const calls: string[] = [];
    const download = await downloadKnowledgeUpload(
      "uploads/lantern-atlas.pdf",
      createDownload(["lantern-atlas.pdf"], calls),
    );

    assertEquals(calls, ["uploads/lantern-atlas.pdf", "lantern-atlas.pdf"]);
    assertEquals(download, {
      uploadPath: "uploads/lantern-atlas.pdf",
      localPath: "/workspace/.uploads/lantern-atlas.pdf",
    });
  });

  it("prefers an upload stored under a literal uploads/ folder", async () => {
    const calls: string[] = [];
    const download = await downloadKnowledgeUpload(
      "uploads/q1.pdf",
      createDownload(["uploads/q1.pdf", "q1.pdf"], calls),
    );

    assertEquals(calls, ["uploads/q1.pdf"]);
    assertEquals(download.localPath, "/workspace/.uploads/uploads/q1.pdf");
  });

  it("reports the requested path when neither upload exists", async () => {
    const calls: string[] = [];
    await assertRejects(
      () => downloadKnowledgeUpload("uploads/missing.pdf", createDownload([], calls)),
      Error,
      "File uploads/missing.pdf not found",
    );
    assertEquals(calls, ["uploads/missing.pdf", "missing.pdf"]);
  });

  it("does not guess another path for other failures", async () => {
    const calls: string[] = [];
    const failure = Object.assign(new Error("forbidden"), { status: 403 });
    await assertRejects(
      () =>
        downloadKnowledgeUpload("uploads/q1.pdf", (uploadPath) => {
          calls.push(uploadPath);
          return Promise.reject(failure);
        }),
      Error,
      "forbidden",
    );
    assertEquals(calls, ["uploads/q1.pdf"]);
  });

  it("does not strip anything from a path outside uploads/", async () => {
    const calls: string[] = [];
    await assertRejects(
      () => downloadKnowledgeUpload("contracts/q1.pdf", createDownload([], calls)),
      Error,
      "File contracts/q1.pdf not found",
    );
    assertEquals(calls, ["contracts/q1.pdf"]);
  });
});

describe("collectKnowledgeSources with --path uploads/<prefix>", () => {
  it("lists the upload store root when no upload sits under a literal uploads/ folder", async () => {
    const listedPrefixes: Array<string | undefined> = [];
    const downloadCalls: string[][] = [];
    const client = createMockClient({
      get: (_path, params) => {
        listedPrefixes.push(params?.path);
        return Promise.resolve({
          data: params?.path === "books/" ? [{ path: "books/lantern-atlas.pdf" }] : [],
          page_info: { next: null },
        });
      },
    });

    const collection = await collectKnowledgeSources(
      { sources: [], path: "uploads/books", all: true, recursive: true },
      {
        client,
        projectSlug: "my-project",
        downloadUploads: createDownloadUploadsStub(downloadCalls),
      },
    );

    assertEquals(listedPrefixes, ["uploads/books", "uploads/books/", "books", "books/"]);
    assertEquals(downloadCalls, [["uploads/books/lantern-atlas.pdf"]]);
    assertEquals(collection.sources.map((source) => source.input), ["uploads/books"]);
  });

  it("lists every upload for --path uploads/", async () => {
    const listedPrefixes: Array<string | undefined> = [];
    const downloadCalls: string[][] = [];
    const client = createMockClient({
      get: (_path, params) => {
        listedPrefixes.push(params?.path);
        return Promise.resolve({
          data: params?.path === undefined ? [{ path: "lantern-atlas.pdf" }] : [],
          page_info: { next: null },
        });
      },
    });

    await collectKnowledgeSources(
      { sources: [], path: "uploads/", all: true, recursive: true },
      {
        client,
        projectSlug: "my-project",
        downloadUploads: createDownloadUploadsStub(downloadCalls),
      },
    );

    assertEquals(listedPrefixes, ["uploads", "uploads/", undefined]);
    assertEquals(downloadCalls, [["uploads/lantern-atlas.pdf"]]);
  });
});
