/**
 * A page render whose result the host may still throw away and repeat.
 *
 * Until the host has decided, the render may only send requests that can be
 * repeated: GET and HEAD. The host alone decides, from its own record. A
 * request carries the mark of its render so that the gateway can tell the
 * renders of one worker apart. The mark decides nothing else. Raw connections
 * carry no mark, so they are refused like a write.
 *
 * Whoever starts a provisional render has to accept or discard it, also when the
 * render fails. An undecided one keeps its worker from sending anything else.
 *
 * Only a worker in a process of its own takes provisional renders. Workers that
 * are threads of one process can reach each other without the gateway.
 *
 * @module security/sandbox/provisional-render
 */

/** Why the gateway refused a request. */
export type RefusedWrite =
  /** Its render, or another one in the worker, was not decided yet. */
  | "undecided"
  /** Its render had been thrown away, or could have been. */
  | "discarded";

/** What the caller of a render gets once one of its requests was refused. */
export class ProvisionalWriteError extends Error {
  override name = "ProvisionalWriteError";

  constructor() {
    super("The render sent a request that cannot be repeated");
  }
}

type RenderState = "undecided" | "accepted" | "discarded" | "refused";

export class ProvisionalRender {
  /** `needsStartedWorker`: rather than wait for a worker to start, the render fails. */
  constructor(readonly options: { readonly needsStartedWorker?: boolean } = {}) {}

  /** Names the render to the gateway. Never logged or shown. */
  readonly mark = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  readonly #end = new AbortController();
  readonly #gates = new Set<ProvisionalRenderGate>();
  #state: RenderState = "undecided";
  #begun = false;
  /** One for each worker that had the render. */
  readonly #beginnings: (() => boolean)[] = [];
  #refusedForOther = false;

  /** Whether the refused request named another render, so this one may have sent nothing. */
  get refusedForOther(): boolean {
    return this.#refusedForOther;
  }

  get state(): RenderState {
    return this.#state;
  }

  /** Aborts once the result can't be accepted any more. */
  get signal(): AbortSignal {
    return this.#end.signal;
  }

  /** Whether a worker was given the render. Until then no project code can have run for it. */
  get dispatched(): boolean {
    return this.#gates.size > 0;
  }

  /** Whether project code may have run for this render. */
  get begun(): boolean {
    this.#begun ||= this.#beginnings.some((hasBegun) => hasBegun());
    return this.#begun;
  }

  /**
   * Accept the result: from here on it is never repeated, and the render may
   * send anything. False when it has to be thrown away instead.
   */
  accept(): boolean {
    if (this.#state === "undecided") this.#state = "accepted";
    return this.#state === "accepted";
  }

  /** Throw the result away. The render's workers take no other render. */
  discard(): void {
    if (this.#state !== "undecided") return;
    this.#state = "discarded";
    this.#closeGates();
    this.#end.abort(new DOMException("The render was thrown away", "AbortError"));
  }

  /** Every worker that had the render, or one of them could still send for it. */
  #closeGates(): void {
    for (const gate of this.#gates) gate.close();
  }

  /** @internal The worker of `gate` gets the render. */
  dispatchTo(gate: ProvisionalRenderGate, hasBegun: () => boolean): void {
    this.#gates.add(gate);
    this.#beginnings.push(hasBegun);
  }

  /** @internal */
  refuse(forOther: boolean): void {
    if (this.#state !== "undecided") return;
    this.#refusedForOther = forOther;
    this.#state = "refused";
    this.#closeGates();
    this.#end.abort(new ProvisionalWriteError());
  }
}

export interface ProvisionalRenderGateEvents {
  /**
   * The worker must take no other render. `lingers` while accepted ones may still
   * send. Called once more, without it, if none of them is accepted in the end.
   */
  onClose: (lingers: boolean) => void;
  onRefused: (reason: RefusedWrite) => void;
}

/** The host's record of the provisional renders in one worker. */
export class ProvisionalRenderGate {
  readonly #renders = new Map<string, ProvisionalRender>();
  readonly #events: ProvisionalRenderGateEvents;
  #closed = false;
  #lingers = false;
  #writes = 0;

  constructor(events: ProvisionalRenderGateEvents) {
    this.#events = events;
  }

  /** Requests other than GET and HEAD that are on their way. */
  get activeWrites(): number {
    return this.#writes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  add(render: ProvisionalRender, hasBegun: () => boolean): void {
    this.#renders.set(render.mark, render);
    render.dispatchTo(this, hasBegun);
  }

  /** Whether the gateway may send a request. A refused write ends all undecided renders. */
  admitsRequest(method: string, mark: string | null): boolean {
    const render = mark === null ? undefined : this.#renders.get(mark);
    if (method === "GET" || method === "HEAD") {
      if (render?.state !== "discarded" && render?.state !== "refused") return true;
      // Nobody waits for it, and accepted renders may need the room. An undecided one can
      // still wait for something that it began, and must not be accepted without that.
      return this.#undecided().length > 0;
    }
    if (render?.state === "accepted") return true;
    return this.#admits(render);
  }

  /**
   * Whether the gateway may pass on something that names no render, such as
   * bytes of a raw connection. After a render was thrown away, that render
   * could be sending them.
   */
  admitsUnmarked(): boolean {
    return this.#admits(undefined);
  }

  /** Count a request that was let through until it ends. */
  trackWrite(method: string, ended: Promise<void>): void {
    if (method === "GET" || method === "HEAD") return;
    this.#writes++;
    const done = () => {
      this.#writes--;
    };
    void ended.then(done, done);
  }

  /** Take no other render, because one was thrown away. */
  close(): void {
    this.#close(this.#undecided().length > 0);
  }

  #close(anyMayBeAccepted: boolean): void {
    const lingers = anyMayBeAccepted ||
      [...this.#renders.values()].some(({ state }) => state === "accepted");
    if (this.#closed && (lingers || !this.#lingers)) return;
    this.#closed = true;
    this.#lingers = lingers;
    this.#events.onClose(lingers);
  }

  /** Note which renders have begun before the worker's own state is gone. */
  workerEnds(): void {
    for (const render of this.#undecided()) void render.begun;
  }

  #undecided(): ProvisionalRender[] {
    return [...this.#renders.values()].filter(({ state }) => state === "undecided");
  }

  #admits(sender: ProvisionalRender | undefined): boolean {
    const undecided = this.#undecided();
    if (undecided.length === 0 && !this.#closed) return true;
    this.#events.onRefused(undecided.length > 0 ? "undecided" : "discarded");
    // The caller of each render asks what its worker does as soon as it ends.
    this.#close(false);
    // Code that the renders share may have sent it for any of them.
    for (const render of undecided) render.refuse(sender !== undefined && sender !== render);
    return false;
  }
}
