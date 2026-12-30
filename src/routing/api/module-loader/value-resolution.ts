/**
 * Bookkeeping for the value lookups of the source capability analysis.
 *
 * One lookup asks many others, and several of them ask about the same part of
 * an expression, so answers are reused. Every lookup also follows a path of
 * bindings it must not visit twice, so its answer can depend on where it was
 * asked. An answer is therefore reused only where everything it depended on is
 * the same.
 *
 * The analysis is synchronous, so one state per thread is enough. Each analysis
 * starts with {@linkcode startValueResolution}.
 *
 * @module
 */

import type { ASTNode } from "#veryfront/extensions/parser/index.ts";

/** A scope of the module, compared by identity. */
export interface ScopeIdentity {
  readonly kind: string;
}

/** A variable of the module, compared by identity. */
export interface BindingIdentity {
  readonly scope: ScopeIdentity;
}

/**
 * The most steps one module may take. It bounds the time and the memory of an
 * analysis. Modules people write need far less; the largest bundled packages
 * can need more.
 */
export const MAX_RESOLUTION_STEPS = 100_000_000;

/**
 * Answers kept for one question, newest first: neighbouring lookups follow
 * similar paths, so the newest answers are the most likely to hold again.
 */
const MAX_ANSWERS_PER_QUESTION = 16;

/**
 * Entries one generation of costly answers may hold together. The previous
 * generation is kept as well, so twice this number bounds the memory.
 */
const MAX_COSTLY_ENTRIES = 8_000_000;

/** The same for all other answers, which mostly help the lookups right after them. */
const MAX_RECENT_ENTRIES = 200_000;

/** What an entry kept until the end counts for, which bounds their memory. */
const STEPS_PER_RECORDED_ENTRY = 100;

/** Entries the postponed lookups of one outermost lookup may keep together. */
const MAX_POSTPONED_ENTRIES = 200_000;

/** What each entry of an answer that a postponed lookup waits for counts for. */
const STEPS_PER_AWAITED_ENTRY = 2;

/** What each value in a list counts for, which bounds the length of the lists. */
const STEPS_PER_LISTED_VALUE = 8;

/** Steps from which an answer stays longer than the latest ones. */
const COSTLY_ANSWER_STEPS = 100;

/** Entries that take as much memory as an answer without any values. */
const ENTRIES_PER_ANSWER = 100;

/** The analysis stopped because the module needs more steps or memory than allowed. */
export class ResolutionLimitError extends Error {
  constructor() {
    super("source analysis exceeded its limits");
    this.name = "ResolutionLimitError";
  }
}

/** Whoever asked for the analysis no longer wants it. */
export class ResolutionStoppedError extends Error {
  constructor() {
    super("source analysis was stopped");
    this.name = "ResolutionStoppedError";
  }
}

/** Shared by all answers, because most lists of an answer are empty. */
const NOTHING: readonly never[] = [];

interface Answer {
  readonly scope: ScopeIdentity;
  readonly value: unknown;
  /** Bindings the lookup asked for that were on the path before it, and that were not. */
  readonly onPath: readonly BindingIdentity[];
  readonly offPath: readonly BindingIdentity[];
  readonly expressions: readonly AskedExpressions[];
  /** Bindings the lookup added to its path, which its caller sees. */
  readonly added: readonly BindingIdentity[];
}

/** Expressions a lookup asked for that were in progress before it, and that were not. */
interface AskedExpressions {
  readonly active: ActiveExpressions;
  readonly inProgress: readonly ASTNode[];
  readonly idle: readonly ASTNode[];
}

/** A lookup to resolve, with everything its answer can depend on. */
interface PendingLookup {
  readonly question: string;
  readonly node: ASTNode;
  readonly scope: ScopeIdentity;
  readonly path: BindingPath;
  readonly inProgress: readonly InProgressExpression[];
  readonly resolve: (path: BindingPath) => unknown;
}

interface InProgressExpression {
  readonly active: ActiveExpressions;
  readonly expression: ASTNode;
  readonly startedAt: number;
}

/** Lookups nest too deep here: resolve `lookup` on its own first. */
class DeeperLookupError extends Error {
  constructor(readonly lookup: PendingLookup) {
    super("source analysis lookup nests too deep");
    this.name = "DeeperLookupError";
  }
}

/** What the lookup being resolved asked for so far. Many ask for nothing. */
interface Recording {
  readonly path: BindingPath;
  readonly pathSize: number;
  readonly startedAt: number;
  bindings: Map<BindingIdentity, boolean> | undefined;
  expressions: Map<ActiveExpressions, Map<ASTNode, boolean>> | undefined;
}

/** Expressions one kind of lookup is resolving now, with the time each started. */
type ActiveExpressions = Map<ASTNode, number>;

/**
 * Lookups that may nest before the next one is resolved on its own. Lookups
 * nest as deep as the code does, so without this the stack would decide which
 * modules can be checked.
 */
const MAX_NESTED_LOOKUPS = 50;

/** Memory one module may keep in use while it is analyzed. */
export const MAX_LIVE_BYTES = 800 * 1024 * 1024;

/**
 * Garbage is collected from this much memory in use, and again after every
 * further `COLLECT_AFTER_BYTES`. Otherwise much more of it would pile up.
 */
const FIRST_COLLECTION_BYTES = 700 * 1024 * 1024;
const COLLECT_AFTER_BYTES = 200 * 1024 * 1024;

/** The memory of this thread. */
export interface ThreadMemory {
  /** Bytes in use, garbage included. */
  usedBytes(): number;
  collectGarbage(): void;
}

/** Steps between two looks at the stop flag and the memory. */
const STEPS_PER_CHECK = 1 << 16;

let stepLimit = MAX_RESOLUTION_STEPS;
let remainingSteps = Infinity;
let nextCheck = 0;
let stopFlag: Int32Array | undefined;
let threadMemory: ThreadMemory | undefined;
let nextCollection = FIRST_COLLECTION_BYTES;
let clock = 0;
let recording: Recording | null = null;
let nestedLookups = 0;
/** The answers to each question, by node. */
type Answers = Map<string, Map<ASTNode, Answer[]>>;
/** Answers that took many steps, and the latest of all others. */
let costlyAnswers: AnswerCache;
let recentAnswers: AnswerCache;
/** Answers a postponed lookup waits for. They stay until the outermost one is resolved. */
let awaitedAnswers: Answers = new Map();
let recordingBindings = true;
let activeExpressions = new Map<string, ActiveExpressions>();

/** Forget everything about the previous module and allow `steps` for this one. */
export function startValueResolution(steps: number = stepLimit): void {
  remainingSteps = steps;
  nextCheck = steps;
  nextCollection = FIRST_COLLECTION_BYTES;
  clock = 0;
  recording = null;
  nestedLookups = 0;
  recordingBindings = true;
  activeExpressions = new Map();
  forgetResolvedValues();
}

/**
 * Stop the analyses on this thread once the first element of `flag` is not
 * zero. The analysis is synchronous, so another thread tells it this way.
 */
export function setStopFlag(flag: Int32Array | undefined): void {
  stopFlag = flag;
}

/** Limit the memory of each analysis on this thread to {@linkcode MAX_LIVE_BYTES}. */
export function setThreadMemory(memory: ThreadMemory | undefined): void {
  threadMemory = memory;
}

/** @internal Replace the step limit in tests; absent restores it. */
export function __setStepLimitForTests(steps: number = MAX_RESOLUTION_STEPS): void {
  stepLimit = steps;
}

/** Run `analysis` with at most `steps` steps for its module. */
export function withinSteps<T>(steps: number, analysis: () => T): T {
  const previous = stepLimit;
  stepLimit = Math.min(steps, previous);
  try {
    return analysis();
  } finally {
    stepLimit = previous;
  }
}

/** Steps left for the current module. */
export function remainingResolutionSteps(): number {
  return remainingSteps;
}

/** Release everything kept for a module once its analysis has ended. */
export function endValueResolution(): void {
  recording = null;
  nestedLookups = 0;
  activeExpressions = new Map();
  forgetResolvedValues();
}

/** Forget every answer, because what the analysis knows about a binding changed. */
export function forgetResolvedValues(): void {
  costlyAnswers = new AnswerCache(MAX_COSTLY_ENTRIES);
  recentAnswers = new AnswerCache(MAX_RECENT_ENTRIES);
  awaitedAnswers = new Map();
}

/**
 * Say that everything about the module's bindings is recorded. Until then a
 * lookup lists a value once for every way that reaches it, because recording
 * one of them can change what the next one leads to.
 */
export function finishRecordingBindings(): void {
  recordingBindings = false;
  forgetResolvedValues();
}

/** Count an entry the analysis keeps until it ends, which costs memory too. */
export function countRecordedEntry(): void {
  countResolutionSteps(STEPS_PER_RECORDED_ENTRY);
}

/** Count work. Throws once the module has used up its steps or was stopped. */
export function countResolutionSteps(steps = 1): void {
  remainingSteps -= steps;
  if (remainingSteps < nextCheck) checkResolution();
}

function checkResolution(): void {
  if (remainingSteps < 0) throw new ResolutionLimitError();
  if (stopFlag !== undefined && Atomics.load(stopFlag, 0) !== 0) throw new ResolutionStoppedError();
  if (threadMemory !== undefined) checkMemory(threadMemory);
  nextCheck = Math.max(0, remainingSteps - STEPS_PER_CHECK);
}

function checkMemory(memory: ThreadMemory): void {
  if (memory.usedBytes() < nextCollection) return;
  memory.collectGarbage();
  const live = memory.usedBytes();
  if (live > MAX_LIVE_BYTES) throw new ResolutionLimitError();
  nextCollection = Math.max(FIRST_COLLECTION_BYTES, live + COLLECT_AFTER_BYTES);
}

/** The bindings a lookup has followed. A copy starts a separate branch. */
export class BindingPath {
  private readonly positions = new Map<BindingIdentity, number>();

  constructor(from?: BindingPath) {
    if (from === undefined) return;
    countResolutionSteps(1 + (from.size >> 2));
    for (const [binding, position] of from.positions) this.positions.set(binding, position);
  }

  get size(): number {
    return this.positions.size;
  }

  has(binding: BindingIdentity): boolean {
    countResolutionSteps();
    noteBinding(binding);
    return this.positions.has(binding);
  }

  add(binding: BindingIdentity): void {
    noteBinding(binding);
    if (!this.positions.has(binding)) this.positions.set(binding, this.positions.size);
  }

  addAll(other: BindingPath): void {
    countResolutionSteps(1 + (other.size >> 2));
    for (const binding of other.positions.keys()) this.add(binding);
  }

  /** @internal Whether the binding was here when the path had `size` bindings. */
  hadBefore(binding: BindingIdentity, size: number): boolean {
    const position = this.positions.get(binding);
    return position !== undefined && position < size;
  }

  /** @internal The bindings added since the path had `size` of them. */
  addedSince(size: number): readonly BindingIdentity[] {
    return size === this.positions.size ? NOTHING : [...this.positions.keys()].slice(size);
  }

  /** @internal Forget the bindings added since the path had `size` of them. */
  returnTo(size: number): void {
    for (const binding of this.addedSince(size)) this.positions.delete(binding);
  }
}

function noteBinding(binding: BindingIdentity): void {
  if (recording === null || recording.bindings?.has(binding)) return;
  recording.bindings ??= new Map();
  recording.bindings.set(binding, recording.path.hadBefore(binding, recording.pathSize));
}

function noteExpression(active: ActiveExpressions, expression: ASTNode): void {
  if (recording === null) return;
  recording.expressions ??= new Map();
  let noted = recording.expressions.get(active);
  if (noted === undefined) {
    noted = new Map();
    recording.expressions.set(active, noted);
  }
  if (noted.has(expression)) return;
  const startedAt = active.get(expression);
  noted.set(expression, startedAt !== undefined && startedAt < recording.startedAt);
}

/**
 * Mark an expression as in progress for one kind of lookup. False when it
 * already is: a value that reads itself adds nothing the outer lookup does not
 * already consider.
 */
export function enterExpression(lookup: string, query: string, expression: ASTNode): boolean {
  const key = `${lookup}:${query}`;
  let active = activeExpressions.get(key);
  if (active === undefined) {
    active = new Map();
    activeExpressions.set(key, active);
  }
  noteExpression(active, expression);
  if (active.has(expression)) return false;
  active.set(expression, clock++);
  return true;
}

export function leaveExpression(lookup: string, query: string, expression: ASTNode): void {
  activeExpressions.get(`${lookup}:${query}`)?.delete(expression);
}

function answerHolds(answer: Answer, scope: ScopeIdentity, path: BindingPath): boolean {
  if (answer.scope !== scope) return false;
  countResolutionSteps(1 + (answer.offPath.length >> 3));
  const isOnPath = (binding: BindingIdentity) => path.hadBefore(binding, path.size);
  return answer.onPath.every(isOnPath) && !answer.offPath.some(isOnPath) &&
    answer.expressions.every(({ active, inProgress, idle }) =>
      inProgress.every((expression) => active.has(expression)) &&
      (active.size === 0 || !idle.some((expression) => active.has(expression)))
    );
}

/** What a recording marked with `mark`. */
function markedAs<T>(mark: boolean, marks?: ReadonlyMap<T, boolean>): readonly T[] {
  if (marks === undefined) return NOTHING;
  const marked: T[] = [];
  for (const [item, value] of marks) if (value === mark) marked.push(item);
  return marked.length === 0 ? NOTHING : marked;
}

function dependencyCount(answer: Answer): number {
  let count = answer.onPath.length + answer.offPath.length;
  for (const { inProgress, idle } of answer.expressions) count += inProgress.length + idle.length;
  return count;
}

/** Entries an answer holds: itself, its values and what it depends on. */
function answerSize(answer: Answer): number {
  const values = Array.isArray(answer.value) ? answer.value.length : 0;
  return ENTRIES_PER_ANSWER + values + answer.added.length + dependencyCount(answer);
}

/** The outer lookup depends on everything the inner one depended on. */
function noteDependencies(answer: Answer): void {
  if (recording === null) return;
  countResolutionSteps(1 + (dependencyCount(answer) >> 2));
  answer.onPath.forEach(noteBinding);
  answer.offPath.forEach(noteBinding);
  for (const { active, inProgress, idle } of answer.expressions) {
    for (const expression of inProgress) noteExpression(active, expression);
    for (const expression of idle) noteExpression(active, expression);
  }
}

/**
 * One value can be reached in many ways, and every way lists it again. The
 * analysis only asks whether some or all values match, so once is enough.
 */
function withoutRepeats<T>(value: T): T {
  if (recordingBindings || !Array.isArray(value) || value.length < 2) return value;
  countResolutionSteps(value.length);
  return [...new Set(value)] as T;
}

/** Count a list a lookup built. Its callers copy it, so it costs memory as well. */
function countValues(value: unknown): void {
  if (Array.isArray(value)) countResolutionSteps(value.length * STEPS_PER_LISTED_VALUE);
}

function findAnswer(
  from: Answers,
  question: string,
  node: ASTNode,
  scope: ScopeIdentity,
  path: BindingPath,
): Answer | undefined {
  return from.get(question)?.get(node)?.find((answer) => answerHolds(answer, scope, path));
}

/** The list of answers kept for a question about a node. */
function answersAbout(kept: Answers, question: string, node: ASTNode): Answer[] {
  let byNode = kept.get(question);
  if (byNode === undefined) {
    byNode = new Map();
    kept.set(question, byNode);
  }
  let known = byNode.get(node);
  if (known === undefined) {
    known = [];
    byNode.set(node, known);
  }
  return known;
}

/** Answers in two generations. The older one goes when the newer one is full. */
class AnswerCache {
  private answers: Answers = new Map();
  private previous: Answers = new Map();
  private entries = 0;

  constructor(private readonly maxEntries: number) {}

  find(
    question: string,
    node: ASTNode,
    scope: ScopeIdentity,
    path: BindingPath,
  ): Answer | undefined {
    const answer = findAnswer(this.answers, question, node, scope, path);
    if (answer !== undefined) return answer;
    const older = findAnswer(this.previous, question, node, scope, path);
    if (older !== undefined) this.keep(question, node, older);
    return older;
  }

  keep(question: string, node: ASTNode, answer: Answer): void {
    this.entries += answerSize(answer);
    if (this.entries > this.maxEntries) {
      this.previous = this.answers;
      this.answers = new Map();
      this.entries = answerSize(answer);
    }
    const known = answersAbout(this.answers, question, node);
    if (known.length === MAX_ANSWERS_PER_QUESTION) {
      this.entries -= answerSize(known.pop() as Answer);
    }
    known.unshift(answer);
  }
}

/**
 * Ask a question about `node`, reusing an earlier answer where it still holds.
 * `question` names the lookup and its other arguments. `resolve` finds the
 * answer. It must follow the path it receives and change nothing else, because
 * it can run again.
 */
export function resolveLookup<T>(
  question: string,
  node: ASTNode,
  scope: ScopeIdentity,
  path: BindingPath,
  resolve: (path: BindingPath) => T,
): T {
  countResolutionSteps();
  const answer = recentAnswers.find(question, node, scope, path) ??
    costlyAnswers.find(question, node, scope, path) ??
    findAnswer(awaitedAnswers, question, node, scope, path);
  if (answer !== undefined) {
    noteDependencies(answer);
    for (const binding of answer.added) path.add(binding);
    countValues(answer.value);
    return answer.value as T;
  }
  if (recording === null) {
    return resolveDeepestFirst({ question, node, scope, path, inProgress: [], resolve }) as T;
  }
  if (nestedLookups === MAX_NESTED_LOOKUPS) {
    countResolutionSteps(path.size);
    throw new DeeperLookupError({
      question,
      node,
      scope,
      path: new BindingPath(path),
      inProgress: expressionsInProgress(),
      resolve,
    });
  }
  return recordAnswer({ question, node, scope, path, resolve }).value as T;
}

/**
 * Resolve an outermost lookup. When lookups nest too deep, the deepest one is
 * resolved first, in the state it was asked in, and the one before it starts
 * again and finds that answer.
 */
function resolveDeepestFirst(outermost: PendingLookup): unknown {
  const pending = [outermost];
  let postponedEntries = 0;
  while (true) {
    const lookup = pending[pending.length - 1] as PendingLookup;
    const pathSize = lookup.path.size;
    const resumed = lookup.inProgress.filter(({ active, expression }) => !active.has(expression));
    for (const { active, expression, startedAt } of resumed) active.set(expression, startedAt);
    try {
      const answer = recordAnswer(lookup);
      pending.pop();
      postponedEntries -= pathSize + lookup.inProgress.length;
      if (pending.length === 0) {
        awaitedAnswers = new Map();
        return answer.value;
      }
      countResolutionSteps(answerSize(answer) * STEPS_PER_AWAITED_ENTRY);
      answersAbout(awaitedAnswers, lookup.question, lookup.node).push(answer);
    } catch (error) {
      if (!(error instanceof DeeperLookupError)) throw error;
      recording = null;
      nestedLookups = 0;
      lookup.path.returnTo(pathSize);
      pending.push(error.lookup);
      postponedEntries += error.lookup.path.size + error.lookup.inProgress.length;
      if (postponedEntries > MAX_POSTPONED_ENTRIES) throw new ResolutionLimitError();
    } finally {
      for (const { active, expression } of resumed) active.delete(expression);
    }
  }
}

function expressionsInProgress(): InProgressExpression[] {
  countResolutionSteps(activeExpressions.size);
  const inProgress: InProgressExpression[] = [];
  for (const active of activeExpressions.values()) {
    for (const [expression, startedAt] of active) {
      inProgress.push({ active, expression, startedAt });
    }
  }
  countResolutionSteps(inProgress.length);
  return inProgress;
}

/** Resolve a lookup and keep its answer with everything it depended on. */
function recordAnswer(lookup: Omit<PendingLookup, "inProgress">): Answer {
  const { node, path, question, scope } = lookup;
  const parent = recording;
  const pathSize = path.size;
  const stepsBefore = remainingSteps;
  const own: Recording = {
    path,
    pathSize,
    startedAt: clock,
    bindings: undefined,
    expressions: undefined,
  };
  recording = own;
  nestedLookups++;
  const resolved = lookup.resolve(path);
  countValues(resolved);
  const answer: Answer = {
    scope,
    value: withoutRepeats(resolved),
    onPath: markedAs(true, own.bindings),
    offPath: markedAs(false, own.bindings),
    expressions: own.expressions === undefined
      ? NOTHING
      : Array.from(own.expressions, ([active, marks]) => ({
        active,
        inProgress: markedAs(true, marks),
        idle: markedAs(false, marks),
      })),
    added: path.addedSince(pathSize),
  };
  recording = parent;
  nestedLookups--;
  noteDependencies(answer);
  const costly = stepsBefore - remainingSteps >= COSTLY_ANSWER_STEPS;
  (costly ? costlyAnswers : recentAnswers).keep(question, node, answer);
  return answer;
}
