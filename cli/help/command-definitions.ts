/**
 * Command Definitions Registry
 *
 * Aggregates help definitions from individual command modules.
 * Each command's help is defined in its own command-help.ts file.
 */

import type { CommandRegistry } from "./types.ts";

// Import help definitions from command subdirectories
import { initHelp } from "../commands/init/command-help.ts";
import { devHelp } from "../commands/dev/command-help.ts";
import { buildHelp } from "../commands/build/command-help.ts";
import { serveHelp } from "../commands/serve/command-help.ts";
import { doctorHelp } from "../commands/doctor/command-help.ts";
import { cleanHelp } from "../commands/clean/command-help.ts";
import { routesHelp } from "../commands/routes/command-help.ts";
import { studioHelp } from "../commands/studio/command-help.ts";
import { stylesHelp } from "../commands/styles/command-help.ts";
import { lockHelp } from "../commands/lock/command-help.ts";
import { analyzeChunksHelp } from "../commands/analyze-chunks/command-help.ts";
import { generateHelp } from "../commands/generate/command-help.ts";
import { pullHelp } from "../commands/pull/command-help.ts";
import { pushHelp } from "../commands/push/command-help.ts";
import { apiKeysHelp } from "../commands/api-keys/command-help.ts";
import { projectHelp } from "../commands/project/command-help.ts";
import { uploadsHelp } from "../commands/uploads/command-help.ts";
import { filesHelp } from "../commands/files/command-help.ts";
import { sandboxHelp } from "../commands/sandbox/command-help.ts";
import { knowledgeHelp } from "../commands/knowledge/command-help.ts";
import { mergeHelp } from "../commands/merge/command-help.ts";
import { deployHelp } from "../commands/deploy/command-help.ts";
import { integrationHelp } from "../commands/integration/command-help.ts";
import { envHelp } from "../commands/env/command-help.ts";
import { upHelp } from "../commands/up/command-help.ts";
import { scheduleHelp } from "../commands/schedule/command-help.ts";
import { schedulesHelp } from "../commands/schedules/command-help.ts";
import { loginHelp } from "../commands/login/command-help.ts";
import { logoutHelp } from "../commands/logout/command-help.ts";
import { whoamiHelp } from "../commands/whoami/command-help.ts";
import { installHelp, uninstallHelp } from "../commands/install/command-help.ts";
import { demoHelp } from "../commands/demo/command-help.ts";
import { mcpHelp } from "../commands/mcp/command-help.ts";
import { issuesHelp } from "../commands/issues/command-help.ts";
import { startHelp } from "../commands/start/command-help.ts";
import { taskHelp } from "../commands/task/command-help.ts";
import { chatHelp } from "../commands/chat/command-help.ts";
import { evalHelp } from "../commands/eval/command-help.ts";
import { workerHelp } from "../commands/worker/command-help.ts";
import { workflowHelp } from "../commands/workflow/command-help.ts";
import { schemaHelp } from "../commands/schema/command-help.ts";
import { testHelp } from "../commands/test/command-help.ts";
import { lintHelp } from "../commands/lint/command-help.ts";
import { skillsHelp } from "../commands/skills/command-help.ts";
import { configHelp } from "../commands/config/command-help.ts";
import { openHelp } from "../commands/open/command-help.ts";
import { linkHelp } from "../commands/link/command-help.ts";
import { unlinkHelp } from "../commands/unlink/command-help.ts";
import { docsHelp } from "../commands/docs/command-help.ts";
import { completionsHelp } from "../commands/completions/command-help.ts";
import { extensionHelp } from "../commands/extension/command-help.ts";
import { webhookHelp } from "../commands/webhook/command-help.ts";
import { webhooksHelp } from "../commands/webhooks/command-help.ts";

/**
 * Central registry of all command help definitions.
 * Each command's help is imported from its respective command-help.ts file.
 */
export const COMMANDS: CommandRegistry = {
  init: initHelp,
  dev: devHelp,
  build: buildHelp,
  serve: serveHelp,
  doctor: doctorHelp,
  clean: cleanHelp,
  routes: routesHelp,
  studio: studioHelp,
  styles: stylesHelp,
  lock: lockHelp,
  "analyze-chunks": analyzeChunksHelp,
  generate: generateHelp,
  pull: pullHelp,
  push: pushHelp,
  "api-keys": apiKeysHelp,
  project: projectHelp,
  uploads: uploadsHelp,
  files: filesHelp,
  knowledge: knowledgeHelp,
  sandbox: sandboxHelp,
  merge: mergeHelp,
  deploy: deployHelp,
  env: envHelp,
  integration: integrationHelp,
  up: upHelp,
  schedule: scheduleHelp,
  schedules: schedulesHelp,
  login: loginHelp,
  logout: logoutHelp,
  whoami: whoamiHelp,
  install: installHelp,
  uninstall: uninstallHelp,
  demo: demoHelp,
  mcp: mcpHelp,
  issues: issuesHelp,
  start: startHelp,
  task: taskHelp,
  chat: chatHelp,
  eval: evalHelp,
  worker: workerHelp,
  workflow: workflowHelp,
  schema: schemaHelp,
  test: testHelp,
  lint: lintHelp,
  skills: skillsHelp,
  config: configHelp,
  open: openHelp,
  link: linkHelp,
  unlink: unlinkHelp,
  docs: docsHelp,
  completions: completionsHelp,
  extension: extensionHelp,
  webhook: webhookHelp,
  webhooks: webhooksHelp,
};
