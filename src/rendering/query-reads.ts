/**
 * Notes whether a render depends on query params that its cache key leaves out.
 *
 * @module rendering/query-reads
 */

import type { QueryParamCacheOptions } from "#veryfront/cache/keys/prefixes.ts";
import { filterQueryParams } from "#veryfront/cache/keys/utils.ts";

/** The reads of one render, or of the page data and its CSS. */
export class QueryReads {
  private dependent = false;
  private routerWatched = false;
  private pageExpected = false;

  constructor(private readonly options?: QueryParamCacheOptions) {}

  /** The output comes from a rendered page: without a watched router it counts as dependent. */
  expectPage(): void {
    this.pageExpected = true;
  }

  /** Project code got the whole address, so what it read is unknown. */
  markDependent(): void {
    this.dependent = true;
  }

  /** The query for project code, noting reads of the params that the key leaves out. */
  watch(query: Record<string, string>): Record<string, string> {
    const note = (name: string | symbol) => {
      if (typeof name === "string" && this.isLeftOut(name)) this.dependent = true;
    };
    return new Proxy(query, {
      get: (target, name, receiver) => {
        note(name);
        return Reflect.get(target, name, receiver);
      },
      has: (target, name) => {
        note(name);
        return Reflect.has(target, name);
      },
      getOwnPropertyDescriptor: (target, name) => {
        note(name);
        return Reflect.getOwnPropertyDescriptor(target, name);
      },
      ownKeys: (target) => {
        this.dependent = true;
        return Reflect.ownKeys(target);
      },
    });
  }

  /** {@link watch} for the query that the router hands to every component. */
  readonly watchRouter = (query: Record<string, string>): Record<string, string> => {
    this.routerWatched = true;
    return this.watch(query);
  };

  /** Whether nothing depends on a param that the cache key leaves out. */
  get ignoresLeftOutParams(): boolean {
    return !this.dependent && (this.routerWatched || !this.pageExpected);
  }

  private isLeftOut(name: string): boolean {
    return filterQueryParams(new URLSearchParams([[name, ""]]), this.options).length === 0;
  }
}
