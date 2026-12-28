/**
 * Notes whether a render may depend on query params that its cache key leaves out.
 *
 * @module rendering/query-reads
 */

/** The query use of one render, or of the page data and its CSS. */
export class QueryReads {
  private dependent = false;
  private routerWatched = false;
  private pageExpected = false;

  /** The output comes from a rendered page: without a watched router it counts as dependent. */
  expectPage(): void {
    this.pageExpected = true;
  }

  /** Project code got the query or the whole address. */
  markDependent(): void {
    this.dependent = true;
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
