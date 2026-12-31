import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { createKnowledgeEventLogger } from "./event-logger.ts";

describe("knowledge event log", () => {
  it("counts UTF-8 bytes and forwards progress even after the log fills", () => {
    const lines: string[] = [];
    const levels: string[] = [];
    const log = createKnowledgeEventLogger(lines, "limit", {
      record: (level) => levels.push(level),
      flush: () => Promise.resolve(),
    });
    log.info("begin", { step: 1 });
    log.warn("猫".repeat(90000));
    log.error("end");
    assertEquals(lines.map((line) => JSON.parse(line)), [{
      level: "info",
      message: "begin",
      step: 1,
    }, { level: "warn", message: "limit" }]);
    assertEquals(levels, ["info", "warn", "error"]);
  });

  it("retains the first thousand events with one overflow warning", () => {
    const lines: string[] = [];
    const log = createKnowledgeEventLogger(lines);
    for (let i = 0; i < 1002; i++) log.info(String(i));
    assertEquals(lines.length, 1001);
    assertEquals(JSON.parse(lines[999]!), { level: "info", message: "999" });
    assertEquals(JSON.parse(lines[1000]!), {
      level: "warn",
      message: "Knowledge ingest logs were truncated",
    });
  });
});
