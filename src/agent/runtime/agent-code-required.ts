/**
 * Imported before anything else by the modules that lead to agent, model and
 * skill code. In a realm that left that code out the import fails, and none of
 * the modules after it run.
 *
 * @module agent/runtime/agent-code-required
 */

import { requireAgentCode } from "./agent-code-admission.ts";

requireAgentCode();
