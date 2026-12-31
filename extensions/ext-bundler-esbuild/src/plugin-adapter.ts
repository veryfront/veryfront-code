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
import type {
  OnLoadResult as EsbuildOnLoadResult,
  Plugin as EsbuildPlugin,
  PluginBuild,
  ResolveOptions,
} from "esbuild";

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
  const resolveImport = (
    args: OnResolveArgs,
    callback: Parameters<BundlerPluginBuild["onResolve"]>[1],
  ) =>
    runInContext(async () => {
      const result = await callback({
        path: args.path,
        importer: args.importer,
        namespace: args.namespace,
        resolveDir: args.resolveDir,
        kind: args.kind,
        pluginData: args.pluginData,
      });
      if (result == null) return result ?? null;
      if (result.path) onResolved(result.path);
      return result as OnResolveResult;
    });
  return {
    name: plugin.name,
    setup(build: PluginBuild) {
      const bridged: BundlerPluginBuild = {
        resolve(path, options) {
          return runInContext(async () => {
            // Resolve kinds remain extensible in the framework contract.
            const result = await build.resolve(path, options as ResolveOptions);
            return {
              ...result,
              errors: await checkMessages(result.errors),
              warnings: await checkMessages(result.warnings),
            } as OnResolveResult;
          });
        },
        onResolve(options, callback) {
          build.onResolve(options, (args) => {
            // This plugin has already had its say about the import.
            return wasAsked(args) ? null : resolveImport(args, callback);
          });
        },
        onLoad(options, callback) {
          build.onLoad(options, (args) =>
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
              // The framework keeps loader names extensible; esbuild validates its supported names.
              return await checkLoaded(result as OnLoadResult, loadArgs) as EsbuildOnLoadResult;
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
