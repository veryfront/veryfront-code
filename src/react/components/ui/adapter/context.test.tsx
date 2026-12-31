import { assertEquals } from "#veryfront/testing/assert.ts";
import { it } from "#veryfront/testing/bdd.ts";
import { renderToString } from "react-dom/server";
import { UIAdapterProvider, useAdapter } from "./context.tsx";
import { builtinAdapter } from "./builtin/index.ts";

it("inherits partial adapters and isolates nested overrides from siblings", () => {
  const tabs = { ...builtinAdapter.tabs };
  const drawer = { ...builtinAdapter.drawer };
  function Probe() {
    const adapter = useAdapter();
    return (
      <span>
        {[
          adapter.name,
          adapter.tabs === tabs,
          adapter.drawer === drawer,
          adapter.toast === builtinAdapter.toast,
        ].join("/")}
      </span>
    );
  }
  const html = renderToString(
    <>
      <UIAdapterProvider adapter={{ name: "outer", tabs }}>
        <UIAdapterProvider adapter={{ drawer }}>
          <Probe />
        </UIAdapterProvider>
        <Probe />
      </UIAdapterProvider>
      <Probe />
    </>,
  );
  assertEquals(
    html,
    "<span>outer/true/true/true</span><span>outer/true/false/true</span><span>builtin/false/false/true</span>",
  );
});
