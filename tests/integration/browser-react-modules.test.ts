import { assertEquals } from "#veryfront/testing/assert.ts";
import { describe, it } from "#veryfront/testing/bdd.ts";
import { REACT_DEFAULT_VERSION } from "#veryfront/utils/constants/cdn.ts";
import { closeChromium, launchChromium } from "../_helpers/playwright.ts";
import { installBrowserReactModules } from "../_helpers/browser-react.ts";

describe("browser React modules", () => {
  it("hydrates and updates with the CDN unavailable, including CPU throttling", async () => {
    const browser = await launchChromium();
    if (!browser) throw new Error("This integration test requires Chromium");
    try {
      for (const rate of [1, 4]) {
        for (let iteration = 0; iteration < 3; iteration++) {
          const context = await browser.newContext();
          await context.route("https://esm.sh/**", (route) => route.abort("timedout"));
          try {
            const page = await context.newPage();
            await installBrowserReactModules(page);
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setCPUThrottlingRate", { rate });
            await page.setContent(`<button id="counter" data-hydrated="no">Count: 0</button>`);
            await page.addScriptTag({
              type: "importmap",
              content: JSON.stringify({
                imports: {
                  react: `https://esm.sh/react@${REACT_DEFAULT_VERSION}`,
                  "react-dom/client":
                    `https://esm.sh/react-dom@${REACT_DEFAULT_VERSION}/client?external=react`,
                },
              }),
            });
            await page.addScriptTag({
              type: "module",
              content: `
              import React from "react";
              import { hydrateRoot } from "react-dom/client";
              function Counter() {
                const [count, setCount] = React.useState(0);
                const [hydrated, setHydrated] = React.useState(false);
                React.useEffect(() => setHydrated(true), []);
                return React.createElement("button", { id: "counter", "data-hydrated": hydrated ? "yes" : "no", onClick: () => setCount(c => c + 1) }, "Count: " + count);
              }
              hydrateRoot(document.body, React.createElement(Counter));
            `,
            });
            await page.waitForSelector('#counter[data-hydrated="yes"]', { timeout: 15_000 });
            await page.click("#counter");
            await page.waitForFunction(() =>
              document.querySelector("#counter")?.textContent === "Count: 1"
            );
            assertEquals(await page.textContent("#counter"), "Count: 1");
          } finally {
            await context.close();
          }
        }
      }
    } finally {
      await closeChromium(browser);
    }
  });
});
