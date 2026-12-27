import type { VeryfrontConfig } from "#veryfront/config";
import type { RuntimeAdapter } from "#veryfront/platform/adapters/base.ts";
import type { EntityInfo, LayoutItem, MdxBundle } from "#veryfront/types";
import type { RenderOptions } from "../types.ts";

export interface IsolatedRenderSupportInput {
  pageInfo: EntityInfo;
  nestedLayouts: readonly LayoutItem[];
  layoutBundle: MdxBundle | undefined;
  projectDir: string;
  adapter: RuntimeAdapter;
  config: VeryfrontConfig | undefined;
  options: RenderOptions;
  /** Whether the page is a client page island ('use client'). */
  hasClientPageIsland: () => Promise<boolean>;
}

/**
 * Names the feature of a page that isolated rendering cannot serve yet, or
 * `undefined` when the page does not use it.
 */
export type IsolatedRenderBlockerCheck = (
  input: IsolatedRenderSupportInput,
) => string | undefined | Promise<string | undefined>;
