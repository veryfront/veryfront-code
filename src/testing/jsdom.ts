/**
 * jsdom for tests, with its ESM-only dependencies loaded first.
 *
 * jsdom is CommonJS, and it `require()`s three ESM-only packages (`parse5`,
 * `@exodus/bytes/encoding.js`, `@exodus/bytes/base64.js`) while it loads. Deno
 * 2.9 resolves that `require(esm)` synchronously, and it can deadlock the
 * isolate when another module import is still in flight (denoland/deno#37354).
 * `chat-composer.shared-context.test.tsx` stalled that way in coverage shards:
 * no test output, and the file's last checkpoint was before its module loaded.
 *
 * Importing the ESM packages statically evaluates them before jsdom runs, so
 * the later `require()` finds them already loaded and has nothing to resolve.
 * Keep these imports above the jsdom export: module order is the whole fix.
 *
 * @module testing/jsdom
 */

import "npm:parse5@8.1.1";
import "npm:@exodus/bytes@1.16.0/encoding.js";
import "npm:@exodus/bytes@1.16.0/base64.js";

export { JSDOM } from "npm:jsdom@28.0.0";
