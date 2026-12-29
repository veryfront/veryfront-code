/**
 * Plugin adapter — converts {@link BundlerPlugin} (the bundler-agnostic
 * contract shape) into an esbuild `Plugin`. The contract's onResolve /
 * onLoad shapes were deliberately designed to match esbuild's, so the
 * translation is near-1:1; this module exists to isolate the esbuild
 * import from the rest of the extension.
 *
 * @module extensions/ext-bundler-esbuild/plugin-adapter
 */

import type {
  BundlerMessage,
  BundlerPlugin,
  BundlerPluginBuild,
  OnLoadArgs,
  OnLoadResult,
  OnResolveArgs,
  OnResolveResult,
} from "veryfront/extensions/bundler";
// deno-lint-ignore no-explicit-any
type EsbuildPlugin = any;

type PluginContextRunner = <T>(callback: () => T) => T;
type PluginDisposeWrapper = (callback: () => unknown) => () => void;

export function toEsbuildPlugin(
  plugin: BundlerPlugin,
  runInContext: PluginContextRunner,
  wrapDispose: PluginDisposeWrapper,
  checkLoaded: (result: OnLoadResult, args: OnLoadArgs) => Promise<OnLoadResult>,
  onResolved: (path: string) => void,
  checkMessages: (messages: BundlerMessage[]) => Promise<BundlerMessage[]>,
  wasAsked: (args: Pick<OnResolveArgs, "resolveDir">) => boolean,
): EsbuildPlugin {
  const resolveImport = async (
    args: OnResolveArgs,
    callback: Parameters<BundlerPluginBuild["onResolve"]>[1],
  ) => {
    const resolveArgs: OnResolveArgs = {
      path: args.path,
      importer: args.importer,
      namespace: args.namespace,
      resolveDir: args.resolveDir,
      kind: args.kind,
      pluginData: args.pluginData,
    };
    const result = await callback(resolveArgs);
    if (result == null) return result ?? null;
    if (result.path) onResolved(result.path);
    return result as OnResolveResult;
  };
  return {
    name: plugin.name,
    // deno-lint-ignore no-explicit-any
    setup(build: any) {
      const bridged: BundlerPluginBuild = {
        resolve(path, options) {
          return runInContext(async () => {
            const result = await build.resolve(path, options);
            return {
              ...result,
              errors: await checkMessages(result.errors),
              warnings: await checkMessages(result.warnings),
            } as OnResolveResult;
          });
        },
        onResolve(options, callback) {
          // deno-lint-ignore no-explicit-any
          build.onResolve(options, (args: any) => {
            // This plugin has already had its say about the import.
            return wasAsked(args) ? null : runInContext(() => resolveImport(args, callback));
          });
        },
        onLoad(options, callback) {
          // deno-lint-ignore no-explicit-any
          build.onLoad(options, (args: any) =>
            runInContext(async () => {
              const loadArgs: OnLoadArgs = {
                path: args.path,
                namespace: args.namespace,
                suffix: args.suffix,
                with: args.with,
                pluginData: args.pluginData,
              };
              const result = await callback(loadArgs);
              if (result == null) return result ?? null;
              return await checkLoaded(result as OnLoadResult, loadArgs);
            }));
        },
        onDispose(callback) {
          build.onDispose(wrapDispose(() => runInContext(callback)));
        },
      };

      return runInContext(() => plugin.setup(bridged));
    },
  };
}
