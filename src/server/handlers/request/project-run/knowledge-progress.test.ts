import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createKnowledgeProgressWriter } from "./knowledge-progress.ts";

describe("knowledge progress writer", () => {
  it("uses safe defaults and emits only recognized progress metadata", async () => {
    const events: unknown[] = [];
    const writer = createKnowledgeProgressWriter((event) => {
      events.push(event);
    });
    writer.record("info", "No metadata");
    writer.record("info", "Missing count", { phase: "file_processing", source_ordinal: 1 });
    writer.record("info", "Invalid phase", { phase: "other", source_ordinal: 1, source_count: 2 });
    writer.record("info", "Fallback", {
      phase: "file_processing",
      source_ordinal: 1.5,
      source_count: Infinity,
      source_type: "unrecognized",
      progress_unit: "unrecognized",
      progress_current: 2,
      progress_total: 4,
      source_name: "internal.txt",
    });
    await writer.flush();
    assertEquals(events, [{
      type: "RUNTIME_EVENT_RECORDED",
      runtime: "veryfront",
      kind: "knowledge_ingest_progress",
      value: {
        version: 1,
        phase: "file_processing",
        source_ordinal: 2,
        source_count: 4,
        source_type: "unknown",
        progress: { unit: "file", current: 2, total: 4 },
      },
    }]);
  });

  it("keeps the first and final parser updates for each source", async () => {
    const values: unknown[] = [];
    const writer = createKnowledgeProgressWriter((event) => {
      if (event.type === "RUNTIME_EVENT_RECORDED") values.push(event.value);
    });
    const metadata = {
      phase: "ppt_slide_completed",
      source_type: "pptx",
      source_count: 2,
      progress_unit: "slide",
      progress_total: 3,
    };
    for (const source of [1, 2]) {
      for (const slide of [1, 2, 3]) {
        writer.record("info", "Slide", {
          ...metadata,
          source_ordinal: source,
          progress_current: slide,
        });
      }
    }
    await writer.flush();
    const update = (source: number, slide: number) => ({
      version: 1,
      phase: "ppt_slide_completed",
      source_ordinal: source,
      source_count: 2,
      source_type: "pptx",
      progress: { unit: "slide", current: slide, total: 3 },
    });
    assertEquals(values, [update(1, 1), update(1, 3), update(2, 1), update(2, 3)]);
  });

  it("reports a synchronous sink failure immediately and on flush", async () => {
    const writer = createKnowledgeProgressWriter(() => {
      throw new Error("Write failed");
    });
    assertThrows(
      () =>
        writer.record("info", "File", {
          phase: "file_processing",
          source_ordinal: 1,
          source_count: 1,
        }),
      Error,
      "Write failed",
    );
    await assertRejects(() => writer.flush(), Error, "Write failed");
  });

  it("stops sending updates after an asynchronous failure", async () => {
    let calls = 0;
    const writer = createKnowledgeProgressWriter(() => {
      calls++;
      return Promise.reject(new Error("Writer closed"));
    });
    const record = () =>
      writer.record("info", "File", {
        phase: "file_completed",
        source_ordinal: 1,
        source_count: 1,
      });
    record();
    await assertRejects(() => writer.flush(), Error, "Writer closed");
    assertThrows(record, Error, "Writer closed");
    assertEquals(calls, 1);
  });
});
