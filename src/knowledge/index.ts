/**
 * Project knowledge retrieval helpers.
 *
 * @module knowledge
 *
 * @example
 * ```ts
 * import { knowledge } from "veryfront/knowledge";
 *
 * const docs = knowledge();
 * await docs.index();
 * const result = await docs.retrieve("SSO login failure");
 * ```
 */

export {
  inspectOkfDocument,
  type OkfDocumentDiagnostic,
  type OkfDocumentInspection,
} from "./okf-document.ts";
export {
  createSearchKnowledgeTool,
  type CreateSearchKnowledgeToolOptions,
  type Knowledge,
  knowledge,
  type KnowledgeConfig,
  type KnowledgeLookupFrontmatterField,
  type KnowledgeLookupInput,
  type KnowledgeLookupItem,
  type KnowledgeLookupOutput,
  type KnowledgeLookupPageInfo,
  type KnowledgeLookupShard,
  type KnowledgeResult,
  type KnowledgeRetrieveOptions,
  type KnowledgeScopeSelector,
  type SearchKnowledgeTool,
} from "./knowledge.ts";
