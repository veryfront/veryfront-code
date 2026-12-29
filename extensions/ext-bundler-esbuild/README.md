# @veryfront/ext-bundler-esbuild

> **Category:** Build | **Contracts:** `Bundler`, `ModuleLexer` | **Built-in**

Provides ESM bundling and module analysis for Veryfront's runtime build pipeline and module-graph analysis, backed by esbuild and es-module-lexer.

Registers two contracts:

- **`Bundler`** — esbuild-backed module bundler (`EsbuildBundler`)
- **`ModuleLexer`** — es-module-lexer-backed ESM scanner (`EsModuleLexer`)

Without this extension, both surfaces throw an install-suggestion error.

## Registration

This extension is auto-enabled by core bootstrap. Add it to `veryfront.config.ts` only when you need to override the built-in registration:

```ts
import extEsbuild from "@veryfront/ext-bundler-esbuild";

export default defineConfig({
  extensions: [extEsbuild()],
});
```

## Provided contracts

| Contract      | Implementation   | Backed by         |
| ------------- | ---------------- | ----------------- |
| `Bundler`     | `EsbuildBundler` | `esbuild`         |
| `ModuleLexer` | `EsModuleLexer`  | `es-module-lexer` |

Both classes are also exported by name so callers can construct an instance outside the registry:

```ts
import { EsbuildBundler, EsModuleLexer } from "@veryfront/ext-bundler-esbuild";
```

## Configuration

No factory options. The extension reads no environment variables and takes no config.

## Lifecycle

The factory's `teardown()` calls `EsbuildBundler.stop()` to release the esbuild service on shutdown.

All `EsbuildBundler` instances in a process share one module-level esbuild service and shutdown
barrier. Await `stop()` after bundler work, and dispose build contexts before stopping the service.

Use the Veryfront `Bundler` contract exclusively for asynchronous esbuild work. Starting the same
raw `esbuild` module outside this adapter makes its child process impossible to track retroactively.
The adapter rejects that mixed-ownership state and requires a process restart instead of reporting
an unverified shutdown as successful.

The service-child tracking matches the esbuild `0.28.1` process contract. Revalidate spawn capture,
plugin disposal ordering, and child-close tests before changing that version.

Short-lived source checks defer identical in-memory requests briefly after an unexpected termination.
You can retry after the cooldown or submit a changed request. Ordinary compiler diagnostics and caller
cancellation do not start a cooldown. Disk-backed requests remain eligible because their files can
change independently of the request.

On Linux, managed compiler processes inherit a bounded allocation allowance. Stricter limits from
those processes' parent are retained. The allowance applies to the shared compiler and short-lived
checks, with a smaller allowance per check to account for concurrent work. A compiler that cannot
allocate within its allowance returns an error. Other platforms retain their existing process limits.

Compiler garbage collection starts below the kernel boundary. Short-lived checks also bound their
compiler worker count so generated sources can complete within that boundary.
