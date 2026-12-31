import { assertEquals, assertThrows } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { createStrictContext } from "./create-strict-context.ts";

const [Count, useCount] = createStrictContext<number>("useCount", "a Count provider");
function Value() {
  return <span>{useCount()}</span>;
}

it("distinguishes a missing provider from a provided zero", () => {
  assertThrows(
    () => renderToString(<Value />),
    Error,
    "useCount must be used within a Count provider",
  );
  assertEquals(
    renderToString(
      <Count.Provider value={0}>
        <Value />
      </Count.Provider>,
    ),
    "<span>0</span>",
  );
});
