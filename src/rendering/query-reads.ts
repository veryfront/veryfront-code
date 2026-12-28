/**
 * Notes whether a render depends on query params that its cache key leaves out.
 *
 * @module rendering/query-reads
 */

import type { QueryParamCacheOptions } from "#veryfront/cache/keys/prefixes.ts";
import { filterQueryParams } from "#veryfront/cache/keys/utils.ts";

/** The reads of one render. A render that reports nothing counts as dependent. */
export class QueryReads {
  private dependent = false;
  private routerWatched = false;

  constructor(private readonly options?: QueryParamCacheOptions) {}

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

  /** Whether the page rendered with a watched router and read no left-out param. */
  get pageIgnoresLeftOutParams(): boolean {
    return this.routerWatched && !this.dependent;
  }

  /** Whether the page's data was resolved without a read of a left-out param. */
  get dataIgnoresLeftOutParams(): boolean {
    return !this.dependent;
  }

  private isLeftOut(name: string): boolean {
    return filterQueryParams(new URLSearchParams([[name, ""]]), this.options).length === 0;
  }
}
