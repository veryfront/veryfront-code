import { createBuiltinExtensions } from "#veryfront/extensions/builtin-extensions.ts";
import { createDeferredResolvedExtension } from "#veryfront/extensions/deferred-extension.ts";
import { importFirstPartyExtensionModule } from "#veryfront/extensions/first-party-import.ts";
import type { ExtensionFactory, ResolvedExtension } from "#veryfront/extensions/types.ts";
import { RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT } from "#veryfront/release-assets/constants.ts";
import type { ReleaseAssetHttpDependencyVendor } from "#veryfront/release-assets/build-executor.ts";
import { getEnvSource } from "#veryfront/utils/env-loader.ts";
import { getHostEnv } from "#veryfront/platform/compat/process/env.ts";

/** Select process-owned extensions before server bootstrap orchestration. */
export function createServerBuiltinExtensions(
  readHostEnv: typeof getHostEnv = getHostEnv,
  readEnvSource: typeof getEnvSource = getEnvSource,
): ResolvedExtension[] {
  const extensions = createBuiltinExtensions();
  // Only the hosted server owns these providers. Local CLI proxies also set PROXY_MODE.
  const localCliProxyMode = readHostEnv("VERYFRONT_CLI_LOCAL_PROXY_MODE") === "1" &&
    readEnvSource("VERYFRONT_CLI_LOCAL_PROXY_MODE").source === "process";
  if (readHostEnv("PROXY_MODE") !== "1" || localCliProxyMode) return extensions;

  extensions.push({
    source: "builtin",
    origin: "hosted server release assets",
    extension: {
      name: "hosted-release-dependency-vendor",
      version: "0.1.0",
      capabilities: [],
      contracts: { provides: [RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT] },
      setup(ctx) {
        ctx.provide<ReleaseAssetHttpDependencyVendor>(
          RELEASE_ASSET_DEPENDENCY_VENDOR_CONTRACT,
          async (code, options) => {
            const { vendorHostedHttpImports } = await import(
              "#veryfront/release-assets/dependency-artifact-builder.ts"
            );
            return await vendorHostedHttpImports(code, options);
          },
        );
      },
    },
  });
  if (readHostEnv("REDIS_URL")) {
    extensions.push(createDeferredResolvedExtension({
      name: "ext-redis",
      source: "builtin",
      origin: "hosted server Redis runtime",
      load: async () => {
        const module = await importFirstPartyExtensionModule<{ default: ExtensionFactory }>(
          "ext-redis",
          "@veryfront/ext-redis",
        );
        return module.default();
      },
    }));
  }
  return extensions;
}
