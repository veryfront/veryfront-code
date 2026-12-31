import { createMockAdapter } from "#veryfront/platform/adapters/mock.ts";
import { assertEquals, assertRejects, assertThrows } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createDatasetFileReader, insertRecords } from "./worker-eval-execution.ts";

describe("worker eval", () => {
  it("inserts streamed records in order without overwriting nested fields", () => {
    const report = { extra: { records: [] }, records: [], count: 2 };
    const records = [{ id: 2 }, { id: 1 }];
    const result = insertRecords(
      JSON.stringify(report, null, 2),
      records.map((item) => JSON.stringify(item)),
    );
    assertEquals(JSON.parse(result), { ...report, records });
    assertThrows(
      () => insertRecords(JSON.stringify({ extra: report.extra }, null, 2), []),
      TypeError,
      "no place",
    );
  });

  it("reads a dataset inside the project and refuses a sibling file", async () => {
    const { fs } = createMockAdapter();
    fs.files.set("/project/examples.json", "[]");
    fs.files.set("/other/examples.json", "[1]");
    const read = createDatasetFileReader(fs, "/project");
    assertEquals(await read("examples.json"), "[]");
    await assertRejects(
      () => read("../other/examples.json"),
      Error,
      "Cannot read the dataset file",
    );
  });

  it("fails closed when the adapter cannot read a bounded project snapshot", async () => {
    const read = createDatasetFileReader({}, "/project");
    await assertRejects(() => read("examples.json"), Error, "Cannot read the dataset file");
  });
});
