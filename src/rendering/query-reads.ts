/**
 * Notes whether a render may depend on query params that its cache key leaves out.
 *
 * @module rendering/query-reads
 */

const requestFailures = new WeakSet<object>();

/** Whether `getServerData` ran before the failure, so only its own request may get it. */
export function isRequestFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && requestFailures.has(error);
}

/** The query use of one render, or of the page data and its CSS. */
export class QueryReads {
  private dependent = false;
  private routerWatched = false;
  private pageExpected = false;
  private serverData = false;

  /** The output comes from a rendered page: without a watched router it counts as dependent. */
  expectPage(): void {
    this.pageExpected = true;
  }

  /** Project code got the query or the whole address. */
  markDependent(): void {
    this.dependent = true;
  }

  /** Project code got the request, or may have. */
  markServerData(): void {
    this.serverData = true;
    this.dependent = true;
  }

  /** Run the work that these notes are about, and mark its failure when it is the request's own. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!this.serverData) throw error;
      const failure = typeof error === "object" && error !== null
        ? error
        : new Error(String(error), { cause: error });
      requestFailures.add(failure);
      throw failure;
    }
  }

  /** For `RouterProvider`: returns what to call when a component takes the query. */
  readonly watchQuery = (): () => void => {
    this.routerWatched = true;
    return () => this.markDependent();
  };

  /** Whether the output is known to be the same without the left-out params. */
  get ignoresLeftOutParams(): boolean {
    return !this.dependent && (this.routerWatched || !this.pageExpected);
  }
}
