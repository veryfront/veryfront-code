import { join } from "#veryfront/compat/path/index.ts";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import { transformToESM } from "#veryfront/transforms/esm/index.ts";
import type { TransformOptions } from "#veryfront/transforms/esm/types.ts";
import { rendererLogger as logger } from "#veryfront/utils";
import { withSpan } from "#veryfront/observability/tracing/otlp-setup.ts";
import { getProjectTmpDir } from "./temp-directory.ts";
import type { ComponentMap, ComponentSource, LoadComponentOptions } from "./types.ts";
import { resolveDependencyPinningSnapshot } from "#veryfront/transforms/esm/package-registry.ts";
import { DEFAULT_REACT_VERSION, getReactImportMap } from "#veryfront/transforms/esm/react-cdn.ts";
import { withImportContextReset } from "#veryfront/platform/compat/import-context.ts";

type TransformedComponent = { name: string; code: string };
type ComponentTransformer = typeof transformToESM;

export function loadComponentsUnified(
  components: ComponentSource[],
  projectDir: string,
  adapter: RuntimeAdapter,
  options: LoadComponentOptions,
): Promise<ComponentMap> {
  return withSpan(
    "modules.loadComponentsUnified",
    async () => {
      const projectId = options?.projectId ?? projectDir;
      const reactVersion = options?.reactVersion;
      const transformOpts = await resolveUnifiedTransformOptions(
        projectDir,
        options,
      );

      const transformedComponents = await transformAllComponents(
        components,
        projectDir,
        adapter,
        transformOpts,
      );

      const tmpDir = await createTempDir(projectId, adapter);

      try {
        await writeComponentFiles(tmpDir, transformedComponents, adapter);

        const entryCode = generateEntryPoint(transformedComponents, reactVersion);
        await adapter.fs.writeFile(join(tmpDir, "entry.js"), entryCode);

        return await importUnifiedComponents(tmpDir, transformedComponents);
      } finally {
        await cleanupTempDirectory(tmpDir, adapter);
      }
    },
    { "modules.projectDir": projectDir, "modules.componentCount": components.length },
  );
}

async function resolveUnifiedTransformOptions(
  projectDir: string,
  options: LoadComponentOptions,
): Promise<TransformOptions> {
  const dependencyPinningSource = options?.dependencyPinningSource ?? projectDir;
  const dependencySnapshot = await resolveDependencyPinningSnapshot(
    dependencyPinningSource,
    options?.dependencyPinningCacheKey,
    options?.dependencyPinningDependencies,
    options?.dependencyPinningConfiguredVersions,
  );
  return {
    projectId: options?.projectId ?? projectDir,
    dev: options?.dev ?? false,
    moduleServerUrl: options?.moduleServerUrl,
    moduleServerOrigin: dependencySnapshot.cacheKey.startsWith("on:")
      ? options?.moduleServerOrigin
      : undefined,
    reactVersion: options?.reactVersion,
    dependencyPinningCacheKey: dependencySnapshot.cacheKey,
    dependencyPinningDependencies: dependencySnapshot.dependencies,
    dependencyPinningConfiguredVersions: dependencySnapshot.configuredVersions,
    dependencyPinningSource,
  };
}

export { resolveUnifiedTransformOptions as _resolveUnifiedTransformOptionsForTest };

async function transformAllComponents(
  components: ComponentSource[],
  projectDir: string,
  adapter: RuntimeAdapter,
  transformOpts: TransformOptions,
  transform: ComponentTransformer = transformToESM,
): Promise<TransformedComponent[]> {
  return await Promise.all(
    components.map(async (comp) => ({
      name: comp.name,
      code: await transform(comp.source, comp.filePath, projectDir, adapter, transformOpts),
    })),
  );
}

export { transformAllComponents as _transformAllComponentsForTest };

async function createTempDir(projectId: string, adapter: RuntimeAdapter): Promise<string> {
  const baseTmp = await getProjectTmpDir(projectId);
  const uniqueTmp = `unified-${Date.now()}-${crypto.randomUUID().slice(0, 12)}`;
  const tmpDir = join(baseTmp, uniqueTmp);

  await adapter.fs.mkdir(tmpDir, { recursive: true });

  return tmpDir;
}

async function writeComponentFiles(
  tmpDir: string,
  components: TransformedComponent[],
  adapter: RuntimeAdapter,
): Promise<void> {
  await Promise.all(
    components.map((comp) => adapter.fs.writeFile(join(tmpDir, `${comp.name}.js`), comp.code)),
  );
}

function generateEntryPoint(components: TransformedComponent[], reactVersion?: string): string {
  const version = reactVersion ?? DEFAULT_REACT_VERSION;
  const reactUrl = getReactImportMap(version).react;

  const imports = components
    .map((comp) => `import { default as ${comp.name} } from './${comp.name}.js'`)
    .join("\n");

  const exports = components.map((comp) => comp.name).join(", ");

  return `
    import * as React from '${reactUrl}'
    ${imports}

    export { ${exports} }
  `.trim();
}

async function importUnifiedComponents(
  tmpDir: string,
  components: TransformedComponent[],
): Promise<ComponentMap> {
  const mod = await withImportContextReset(
    `file://${join(tmpDir, "entry.js")}?t=${Date.now()}`,
    (address) => import(address),
  );

  const result: ComponentMap = {};
  for (const { name } of components) {
    result[name] = mod[name];
  }

  return result;
}

async function cleanupTempDirectory(tmpDir: string, adapter: RuntimeAdapter): Promise<void> {
  try {
    await adapter.fs.remove(tmpDir, { recursive: true });
  } catch (error) {
    logger.warn("Failed to cleanup temp directory", { tmpDir, error });
  }
}
