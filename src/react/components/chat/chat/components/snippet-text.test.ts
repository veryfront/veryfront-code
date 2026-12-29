import { assertEquals } from "#veryfront/testing/assert";
import { describe, it } from "#veryfront/testing/bdd";
import { snippetText } from "./snippet-text.ts";

describe("snippetText", () => {
  it("reads a heading as its words", () => {
    assertEquals(
      snippetText("## Wind Safety Tip – Avoid having the front door open"),
      "Wind Safety Tip – Avoid having the front door open",
    );
  });

  it("drops bold, italic, code and link marks but keeps their text", () => {
    assertEquals(
      snippetText(
        "Turn **off** the _main_ valve, see `valve_a` in [the manual](https://x.test/m).",
      ),
      "Turn off the main valve, see valve_a in the manual.",
    );
  });

  it("drops list and quote marks at the start of a line", () => {
    assertEquals(
      snippetText("- Water the ferns\n1. Feed the cat\n> Lock up"),
      "Water the ferns\nFeed the cat\nLock up",
    );
  });

  it("keeps snake_case words, sums and plain asterisks", () => {
    assertEquals(snippetText("Set max_retries to 2 * 3 today"), "Set max_retries to 2 * 3 today");
  });

  it("keeps a heading on its own line, one break from its text", () => {
    assertEquals(
      snippetText("## Agents\n\n\nAgents accept messages."),
      "Agents\nAgents accept messages.",
    );
  });

  it("reads a table row as its cells", () => {
    assertEquals(
      snippetText("| Day | Bin |\n| --- | --- |\n| Tue | Green |"),
      "Day Bin\nTue Green",
    );
  });

  it("keeps pipes outside a table, and code exactly as written", () => {
    assertEquals(snippetText("Run `cat file | sort`."), "Run cat file | sort.");
    assertEquals(snippetText("Use a || b when either will do"), "Use a || b when either will do");
    assertEquals(snippetText("Call `__init__` and `a**b`"), "Call __init__ and a**b");
  });

  it("keeps a fenced block's lines as written, without its fences", () => {
    assertEquals(
      snippetText("Steps:\n```sh\n# stop the boiler\n- not a list\n```\nDone."),
      "Steps:\n# stop the boiler\n- not a list\nDone.",
    );
  });
});
