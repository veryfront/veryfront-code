/**
 * Import this helper for its side effect when testing the Tailwind compile path.
 * It activates the deferred `CSSProcessor` supplied by `@veryfront/ext-css-tailwind`.
 *
 * Keep the fixture aligned with a default install. `ext-css-lightning` is opt-in.
 * A global optimizer stub would hide missing `CSSOptimizationEngine` handling.
 * Tests that need an optimizer must call `installTestCSSOptimizationEngine` or
 * `withTestCSSOptimizationEngine` explicitly.
 *
 * Call `registerTailwindExtension()` after `startProductionServer()` in E2E tests
 * because bootstrap resets the extension registry.
 *
 * @module html/styles-builder/__tests__/css-processor-setup
 */

import { register as registerContract } from "#veryfront/extensions/contracts.ts";
import extTailwindFactory from "../../../../extensions/ext-css-tailwind/src/index.ts";

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export async function registerTailwindExtension(): Promise<void> {
  const ext = extTailwindFactory();
  const ctx = {
    config: {},
    logger: noopLogger,
    provide: (name: string, impl: unknown) => registerContract(name, impl),
    get: () => undefined,
    resolve: () => {
      throw new Error("resolve not used in setup");
    },
  };
  await ext.setup?.(ctx as never);
}

await registerTailwindExtension();
