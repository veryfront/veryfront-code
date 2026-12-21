import "#veryfront/schemas/_test-setup.ts";
import { assertEquals, assertRejects } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import {
  guardQueuedPart,
  planObsoleteKnowledgeParts,
  readPublishedKnowledgeResource,
  retireObsoleteKnowledgeParts,
} from "./retire-parts.ts";
import { buildPartResource, buildPartSourceKey } from "./source-parts.ts";

const ROOT_PATH = "knowledge";
const RESOURCE = "uploads/moby-dick.md";
const SOURCE_KEY = JSON.stringify(["upload", RESOURCE]);

/** A canonical part document carrying the identity ingest published it with. */
function buildPartDocument(part: number, resource = buildPartResource(RESOURCE, part)): string {
  return [
    "---",
    'type: "Document"',
    `title: "Moby-Dick (part ${part})"`,
    `resource: ${JSON.stringify(resource)}`,
    'source_type: "md"',
    "generated:",
    '  by: "veryfront/0.0.0-test"',
    `  source_key: ${JSON.stringify(buildPartSourceKey(SOURCE_KEY, resource, part))}`,
    "---",
    "",
    `The span of part ${part}.`,
    "",
  ].join("\n");
}

function partPath(part: number): string {
  return part === 1 ? "knowledge/moby-dick.md" : `knowledge/moby-dick-part-${part}.md`;
}

/**
 * A project scope holding the named parts, resolving each by its own identity.
 *
 * The real lookup matches a document by `[kind, resource]`, so the fake answers
 * from the part's resource and not from the path it happens to live at.
 */
function createScope(documents: Map<number, string>) {
  const deleted: string[] = [];
  const deleteGuards: Array<{ remotePath: string; versionId: string }> = [];
  const byPath = new Map<string, string>();
  for (const [part, content] of documents) byPath.set(partPath(part), content);
  const partOfResource = (resource: string): number | undefined => {
    for (const part of documents.keys()) {
      if (buildPartResource(RESOURCE, part) === resource) return part;
    }
    return undefined;
  };
  return {
    deleted,
    deleteGuards,
    input: {
      firstPublication: { path: partPath(1), version_id: "v1" },
      rootPath: ROOT_PATH,
      resource: RESOURCE,
      legacySource: RESOURCE,
      sourceKey: SOURCE_KEY,
      findSource: (lookup: { resource: string }) => {
        const part = partOfResource(lookup.resource);
        return Promise.resolve(
          part === undefined ? undefined : { path: partPath(part), versionId: `v${part}` },
        );
      },
      readRemoteFile: (remotePath: string) => {
        const content = byPath.get(remotePath);
        return Promise.resolve(content === undefined ? undefined : { content });
      },
      deleteRemoteFile: (remotePath: string, expected: { versionId: string }) => {
        deleteGuards.push({ remotePath, versionId: expected.versionId });
        if (!byPath.delete(remotePath)) return Promise.reject(new Error("not found"));
        deleted.push(remotePath);
        return Promise.resolve();
      },
    },
  };
}

function createParts(parts: number[]): Map<number, string> {
  return new Map(parts.map((part) => [part, buildPartDocument(part)]));
}

describe("readPublishedKnowledgeResource", () => {
  it("keeps only a resource verified against the source key", async () => {
    const scope = createScope(createParts([1]));
    assertEquals(await readPublishedKnowledgeResource(scope.input), RESOURCE);
    assertEquals(
      await readPublishedKnowledgeResource({
        ...scope.input,
        sourceKey: JSON.stringify(["local", "/another/source.md"]),
      }),
      undefined,
    );
    assertEquals(
      await readPublishedKnowledgeResource({
        ...scope.input,
        findSource: async () => undefined,
      }),
      undefined,
    );
    assertEquals(
      await readPublishedKnowledgeResource({
        ...scope.input,
        readRemoteFile: async () => undefined,
      }),
      undefined,
    );
  });

  it("refuses lookup paths outside the canonical scope before reading", async () => {
    const scope = createScope(createParts([1]));
    for (const path of ["uploads/source.md", "knowledge/../source.md", "knowledge/source.txt"]) {
      await assertRejects(
        () =>
          readPublishedKnowledgeResource({
            ...scope.input,
            findSource: async () => ({ path, versionId: "v1" }),
            readRemoteFile: () => {
              throw new Error("must not read an untrusted path");
            },
          }),
        Error,
        "outside the requested Markdown scope",
      );
    }
  });
});

describe("planObsoleteKnowledgeParts", () => {
  it("finds every part beyond the ones the source needs now", async () => {
    const scope = createScope(createParts([1, 2, 3]));
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 2 }), [
      { part: 3, remotePath: "knowledge/moby-dick-part-3.md", versionId: "v3" },
    ]);
    // A source back within the chunk cap publishes one document again, so every
    // later part of the previous split is obsolete.
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 1 }), [
      { part: 2, remotePath: "knowledge/moby-dick-part-2.md", versionId: "v2" },
      { part: 3, remotePath: "knowledge/moby-dick-part-3.md", versionId: "v3" },
    ]);
  });

  it("finds nothing when the source still needs every published part", async () => {
    const scope = createScope(createParts([1, 2, 3]));
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 3 }), []);
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 4 }), []);
  });

  it("stops at the first position the source has no document for", async () => {
    // Parts are numbered without gaps. A part behind a gap was not published by
    // this split, so the search does not reach past the gap to claim it.
    const scope = createScope(createParts([1, 2, 4]));
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 2 }), []);
  });

  it("leaves a document that does not carry the part's own identity", async () => {
    // A file named like a part, found at the part's path, but keyed to a
    // resource of its own: a hand-written document ingest never published.
    const scope = createScope(
      new Map([[1, buildPartDocument(1)], [
        3,
        buildPartDocument(3, "notes/by-hand.md"),
      ]]),
    );
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 2 }), []);
  });

  it("retires nothing for a source with no canonical key to derive a part from", async () => {
    // Splitting requires a canonical key, so such a source has never published a
    // part. Deriving one would throw and fail an ingest that only published once.
    const scope = createScope(createParts([1, 2]));
    assertEquals(
      await planObsoleteKnowledgeParts({
        ...scope.input,
        sourceKey: "a legacy key that is not a canonical pair",
        partCount: 1,
      }),
      [],
    );
  });

  it("leaves a matched document that does not parse as canonical knowledge", async () => {
    const scope = createScope(new Map([[1, buildPartDocument(1)], [2, "no frontmatter here\n"]]));
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 1 }), []);
  });
});

describe("guardQueuedPart", () => {
  it("cannot delete a newer replacement for a superseded create", async () => {
    const scope = createScope(createParts([1, 2, 3]));
    const publication = {
      ...scope.input,
      firstPublication: { path: partPath(1), version_id: "old" },
    };
    const attempted: string[] = [];
    await assertRejects(
      () =>
        guardQueuedPart(publication, {
          receipt: { path: partPath(3), version_id: "just-created" },
          deleteRemoteFile: async (path, expected) => {
            attempted.push(expected.versionId);
            if (expected.versionId !== "v3") throw new Error("Version conflict");
            await scope.input.deleteRemoteFile(path, expected);
          },
        }),
      Error,
      "Version conflict",
    );
    assertEquals(attempted, ["just-created"]);
    assertEquals(scope.deleted, []);
  });

  it("never undoes a create without its acknowledged version", async () => {
    const scope = createScope(createParts([1, 2]));
    await assertRejects(
      () =>
        guardQueuedPart(
          { ...scope.input, firstPublication: { path: partPath(1), version_id: "old" } },
          { receipt: { path: partPath(2) }, deleteRemoteFile: scope.input.deleteRemoteFile },
        ),
      Error,
      "without a version",
    );
    assertEquals(scope.deleteGuards, []);
  });
});

describe("retireObsoleteKnowledgeParts", () => {
  it("deletes the obsolete parts from the last position down and reports them in order", async () => {
    const scope = createScope(createParts([1, 2, 3, 4]));
    const reported: number[] = [];
    const retired = await retireObsoleteKnowledgeParts({
      ...scope.input,
      partCount: 1,
      onRetired: (part) => reported.push(part.part),
    });

    // Deleting downward keeps the surviving parts contiguous, so a delete that
    // fails leaves a run the next ingest still finds.
    assertEquals(scope.deleted, [
      "knowledge/moby-dick-part-4.md",
      "knowledge/moby-dick-part-3.md",
      "knowledge/moby-dick-part-2.md",
    ]);
    assertEquals(reported, [4, 3, 2]);
    assertEquals(retired.map((part) => part.part), [2, 3, 4]);
    // Every delete carries the version its identity was confirmed at, so the
    // content API refuses it when another run has republished that part.
    assertEquals(scope.deleteGuards, [
      { remotePath: "knowledge/moby-dick-part-4.md", versionId: "v4" },
      { remotePath: "knowledge/moby-dick-part-3.md", versionId: "v3" },
      { remotePath: "knowledge/moby-dick-part-2.md", versionId: "v2" },
    ]);
    assertEquals(await planObsoleteKnowledgeParts({ ...scope.input, partCount: 1 }), []);
  });

  it("does not delete without a verifiable first publication", async () => {
    const scope = createScope(createParts([1, 2]));
    for (
      const firstPublication of [{ path: partPath(1) }, { path: "other.md", version_id: "v1" }]
    ) {
      await assertRejects(
        () => retireObsoleteKnowledgeParts({ ...scope.input, firstPublication, partCount: 1 }),
        Error,
        "Refused to retire parts",
      );
    }
    assertEquals(scope.deleteGuards, []);
  });

  it("reports the failed path and keeps the parts it could not reach", async () => {
    const scope = createScope(createParts([1, 2, 3]));
    const error = await assertRejects(
      () =>
        retireObsoleteKnowledgeParts({
          ...scope.input,
          partCount: 1,
          deleteRemoteFile: (remotePath: string, expected: { versionId: string }) =>
            remotePath.endsWith("-part-3.md")
              ? Promise.reject(new Error("403 Forbidden"))
              : scope.input.deleteRemoteFile(remotePath, expected),
        }),
      Error,
      "knowledge/moby-dick-part-3.md",
    ) as Error;
    assertEquals(error.message.includes("403 Forbidden"), true);
    // Part 3 failed first, so part 2 is never deleted and the run stays contiguous.
    assertEquals(scope.deleted, []);
  });

  /**
   * Answers the plan's read of part 2 from the scope and its guarded read, the
   * one immediately before the delete, with `republished`. That is the window a
   * concurrent ingest of a longer version of this source writes in.
   */
  function readPart2AgainAs(
    scope: ReturnType<typeof createScope>,
    republished: { content: string; versionId?: string } | undefined,
  ) {
    let guarded = false;
    return (remotePath: string) => {
      if (!remotePath.endsWith("-part-2.md")) return scope.input.readRemoteFile(remotePath);
      if (guarded) return Promise.resolve(republished);
      guarded = true;
      return scope.input.readRemoteFile(remotePath);
    };
  }

  it("refuses a part another run republished after the plan confirmed it", async () => {
    const scope = createScope(createParts([1, 2]));
    const error = await assertRejects(
      () =>
        retireObsoleteKnowledgeParts({
          ...scope.input,
          partCount: 1,
          readRemoteFile: readPart2AgainAs(scope, {
            content: buildPartDocument(2),
            versionId: "published-by-another-run",
          }),
        }),
      Error,
      "another run published it",
    ) as Error;
    assertEquals(error.message.includes("knowledge/moby-dick-part-2.md"), true);
    assertEquals(scope.deleted, []);
  });

  it("passes over a part another run already retired", async () => {
    const scope = createScope(createParts([1, 2]));
    // Found by the plan, gone by the time this run deletes it. Nothing is lost,
    // so the retirement reports nothing retired rather than failing.
    const retired = await retireObsoleteKnowledgeParts({
      ...scope.input,
      partCount: 1,
      readRemoteFile: readPart2AgainAs(scope, undefined),
    });

    assertEquals(retired, []);
    assertEquals(scope.deleted, []);
  });

  it("retires nothing for a source whose split is unchanged", async () => {
    const scope = createScope(createParts([1, 2]));
    assertEquals(await retireObsoleteKnowledgeParts({ ...scope.input, partCount: 2 }), []);
    assertEquals(scope.deleted, []);
  });
});
