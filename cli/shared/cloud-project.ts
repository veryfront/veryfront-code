import { createCloudOnboardingTransport } from "./cloud-onboarding-transport.ts";
import { getApiUrl } from "./constants.ts";
import {
  createApiClient,
  resolveConfigWithAuthNoModule,
  resolveManagementConfigNoModule,
} from "./config.ts";
import { getEnvironmentConfig } from "veryfront/config";
import { inferProjectSlugFromDirectory, persistProjectLink } from "./project-resolution.ts";
import { saveSharedProjectAssociation } from "./project-link.ts";
import { reserveProjectSlug } from "./reserve-slug.ts";
import { isNotFoundError, lstat, readTextFile, writeTextFile } from "veryfront/fs";
import { join, resolve } from "veryfront/internal/platform/path";
import { deleteEnv, getEnv, setEnv } from "#cli/process-env";
import { getEnvSource, parseProjectEnv as parse } from "veryfront/utils/env-loader";
import { refreshEnvironmentConfig } from "#cli/environment-config";
import { promptForEnvVars } from "../utils/env-prompt.ts";
import { PROVIDER_KEY_ENV_NAMES } from "./inference-setup.ts";
import { select } from "../utils/terminal-select.ts";

const SERVICE_LAYER_ENV = "VERYFRONT_SERVICE_LAYER";
/** The line My own key saves; choosing Cloud later removes exactly this line. */
const SAVED_LOCAL_SERVICE_LAYER = `${SERVICE_LAYER_ENV}=local`;

/** The project's `.env`; `linked` when it is a symbolic link, which is never written through. */
async function readProjectEnv(
  projectDir: string,
): Promise<{ path: string; content: string; linked: boolean }> {
  const path = join(projectDir, ".env");
  try {
    if ((await lstat(path)).isSymlink) return { path, content: "", linked: true };
    return { path, content: await readTextFile(path), linked: false };
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    return { path, content: "", linked: false };
  }
}

/**
 * Undo an earlier My own key choice once the project is linked to Cloud: drop
 * the one top-level `VERYFRONT_SERVICE_LAYER=local` line in `.env`, and its
 * value in this process when that file set it. Any other setting (the shell,
 * another env file, a duplicate or another spelling) is an explicit override
 * and stays.
 */
async function clearSavedLocalServiceLayer(projectDir: string): Promise<void> {
  const { path, content, linked } = await readProjectEnv(projectDir);
  if (linked) return;
  const { [SERVICE_LAYER_ENV]: saved, ...others } = parse(content);
  if (saved !== "local") return;
  const lines = content.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim() !== SAVED_LOCAL_SERVICE_LAYER) continue;
    const next = lines.toSpliced(i, 1).join("\n");
    // A matching line inside a quoted multiline value is content, not the
    // setting; a blank assignment left behind counts as unset.
    const { [SERVICE_LAYER_ENV]: left = "", ...after } = parse(next);
    if (left.trim() || !sameEnv(after, others)) continue;
    await writeTextFile(path, next);
    const source = getEnvSource(SERVICE_LAYER_ENV);
    if (source.source === "env-file" && resolve(source.file) === resolve(path)) {
      deleteEnv(SERVICE_LAYER_ENV);
      refreshEnvironmentConfig();
    }
    return;
  }
}

function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * How the reader answered: linked a project, declined Cloud, or dismissed a
 * prompt. A caller reports what the reader needs next, because only the caller
 * knows whether inference is already configured.
 */
export type CloudProjectChoice = "linked" | "key" | "declined" | "cancelled";

/** Associate source without publishing it; new login credentials stay in the private login store. */
export async function chooseCloudProject(
  projectDir: string,
  prompt: typeof select = select,
  options: {
    timeoutMs?: number;
    create?: boolean;
    quiet?: boolean;
    promptForEnvVars?: typeof promptForEnvVars;
  } = {},
): Promise<CloudProjectChoice> {
  const source = options.create ? "cloud" : await prompt("How should your agent get a model?", [
    {
      value: "cloud",
      label: "Veryfront Cloud",
      description: "Use credits or your account's selected OpenAI or Anthropic key",
    },
    {
      value: "key",
      label: "My own key",
      description: "Call your provider directly from this machine",
    },
    { value: "later", label: "Later" },
  ], 0);
  if (source === "key") {
    const name = await prompt("Select your model provider:", [
      {
        value: "OPENAI_API_KEY",
        label: "OpenAI",
        description: "Works with the default agent model",
      },
      { value: "ANTHROPIC_API_KEY", label: "Anthropic" },
      { value: "GOOGLE_API_KEY", label: "Google" },
      { value: "MISTRAL_API_KEY", label: "Mistral" },
    ], 0);
    if (!name || !PROVIDER_KEY_ENV_NAMES.some((key) => key === name)) return "cancelled";
    const { path, content, linked } = await readProjectEnv(projectDir);
    if (linked) throw new Error("Cannot write a model key through a .env symbolic link.");
    const defined = parse(content);
    const existing = defined[name];
    const result = await (options.promptForEnvVars ?? promptForEnvVars)([{
      name,
      description: "Your model provider API key",
      sensitive: true,
      required: false,
    }], { prefilledValues: existing ? { [name]: existing } : {} });
    const value = result.values[name]?.trim();
    if (!value) return "declined";
    // A stored Veryfront login would otherwise route runs through the Cloud
    // gateway, so choosing a key also turns Cloud off, on this and later starts.
    // Quote the key so dotenv never treats its characters as comments or interpolation.
    const lines = [
      ...(existing ? [] : [`${name}=${JSON.stringify(value)}`]),
      ...(defined[SERVICE_LAYER_ENV]?.trim() ? [] : [SAVED_LOCAL_SERVICE_LAYER]),
    ];
    if (lines.length) {
      const separator = content && !content.endsWith("\n") ? "\n" : "";
      await writeTextFile(path, `${content}${separator}${lines.join("\n")}\n`);
    }
    // dev has already loaded .env before this prompt; apply the choice on this start too.
    setEnv(name, value);
    if (!getEnv(SERVICE_LAYER_ENV)?.trim()) setEnv(SERVICE_LAYER_ENV, "local");
    refreshEnvironmentConfig();
    if (name !== "OPENAI_API_KEY") {
      console.log(`  Set your agent's model to "auto" or "<provider>/<model>" to use this key.`);
    }
    return "key";
  }
  if (source !== "cloud") return "declined";
  const mode = options.create ? "new" : await prompt("Choose a cloud project:", [
    { value: "new", label: "Create a new cloud project" },
    { value: "existing", label: "Use an existing cloud project" },
  ], 0);
  if (!mode) return "cancelled";

  const env = getEnvironmentConfig();
  const authOptions = {
    transport: createCloudOnboardingTransport(getApiUrl(env), options.timeoutMs),
    throwOnCredentialValidationUnavailable: true,
  };
  const resolve = options.create ? resolveManagementConfigNoModule : resolveConfigWithAuthNoModule;
  const config = await resolve(projectDir, {
    ...env,
    projectSlug: await inferProjectSlugFromDirectory(projectDir),
  }, authOptions);
  const transport = createCloudOnboardingTransport(config.apiUrl, options.timeoutMs);
  const client = createApiClient(config, transport);
  let project: { id: string; slug: string };
  if (mode === "new") {
    const reserved = await reserveProjectSlug(
      config.projectSlug,
      config.apiToken,
      undefined,
      config.apiUrl,
      { transport },
    );
    project = { id: reserved.projectId, slug: reserved.slug };
  } else {
    const projects: { id: string; slug: string; name?: string }[] = [];
    let cursor: string | undefined;
    do {
      const response = await client.get<{ data: typeof projects; page_info?: { next?: string } }>(
        "/projects",
        {
          limit: "100",
          ...(cursor ? { cursor } : {}),
        },
      );
      projects.push(...response.data);
      cursor = response.page_info?.next;
    } while (cursor);
    if (!projects.length) {
      throw new Error(
        'No cloud projects found. Run veryfront dev again and choose "Create a new cloud project".',
      );
    }
    const id = await prompt(
      "Select a cloud project:",
      projects.map((entry) => ({
        value: entry.id,
        label: entry.name ?? entry.slug,
        description: entry.slug,
      })),
      0,
    );
    if (!id) return "cancelled";
    project = projects.find((entry) => entry.id === id)!;
  }
  await persistProjectLink(projectDir, config, project);
  await saveSharedProjectAssociation(projectDir, project.slug, config.apiUrl);
  // The project is linked now; a .env the cleanup cannot read or write must
  // not turn that into a failed setup.
  await clearSavedLocalServiceLayer(projectDir).catch(() => {
    console.log(
      `  Could not update .env. Remove ${SAVED_LOCAL_SERVICE_LAYER} from it if present to use Cloud.`,
    );
  });
  if (!options.quiet) {
    console.log(
      `  ✓ Linked local project to cloud project ${project.slug}. npm run dev syncs source automatically; veryfront push syncs without starting dev.`,
    );
  }
  return "linked";
}

/** Keep an existing provider key usable when an unlinked dev project skips setup. */
export function useExistingProviderKey(): boolean {
  const available = [...PROVIDER_KEY_ENV_NAMES, "GOOGLE_GENERATIVE_AI_API_KEY"].some((name) =>
    Boolean(getEnv(name)?.trim())
  );
  if (available && !getEnv(SERVICE_LAYER_ENV)?.trim()) {
    setEnv(SERVICE_LAYER_ENV, "local");
    refreshEnvironmentConfig();
  }
  return available;
}
