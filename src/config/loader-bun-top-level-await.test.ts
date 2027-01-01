import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { BabelParseOnlyParser } from "@veryfront/ext-parser-babel/parser-only";
import { bunConfigHasTopLevelAwait } from "./loader-bun-top-level-await.ts";

const CONFIG_PATH = "veryfront.config.ts";
const getParser = () => Promise.resolve(new BabelParseOnlyParser());

describe("Bun async config preflight", () => {
  it("distinguishes computed keys from deferred function bodies", async () => {
    assertEquals(
      await bunConfigHasTopLevelAwait(
        "const value = { [await Promise.resolve('key')]: true }; export default value;",
        CONFIG_PATH,
        getParser,
      ),
      true,
    );
    assertEquals(
      await bunConfigHasTopLevelAwait(
        "async function deferred() { await Promise.resolve(); } export default deferred;",
        CONFIG_PATH,
        getParser,
      ),
      false,
    );
  });

  it("avoids loading the parser for a source without await", async () => {
    let parserCalls = 0;
    const loadParser = () => {
      parserCalls++;
      return getParser();
    };
    assertEquals(
      await bunConfigHasTopLevelAwait("export default {};", CONFIG_PATH, loadParser),
      false,
    );
    assertEquals(parserCalls, 0);
  });

  it("uses the async import fallback when an await-bearing source fails to parse", async () => {
    assertEquals(await bunConfigHasTopLevelAwait("await (", CONFIG_PATH, getParser), true);
  });
});
