/**
 * Find breaks that TypeScript assignability accepts.
 *
 * The compiler lets a type lose an optional property, a function take fewer
 * parameters, a method take narrower ones, a property become `readonly` and any
 * part become `any`. Each of these can stop a project from compiling, so this
 * walks the previous and the new type side by side and reports them.
 *
 * What it cannot compare is reported as `not-compared`, so it needs an approval
 * instead of passing. Known gaps: a wider parameter of a method on an exported
 * interface that projects write themselves, a narrower property of a result
 * object that projects write to, and a type alias that got narrower inside a
 * method with type parameters.
 */

import { ts } from "#ts-morph/bootstrap";

export type ShapeBreakKind =
  | "became-any"
  | "became-readonly"
  | "default-changed"
  | "assertion-changed"
  | "member-removed"
  | "not-compared"
  | "parameters-changed"
  | "write-narrowed";

/**
 * Who provides the value. A project reads an `output`, such as a result. It
 * writes an `input`, such as an options object or a callback.
 */
type Position = "output" | "input";

interface Pair {
  before: ts.Type;
  after: ts.Type;
  path: string;
  position: Position;
  /** Inside a generic signature, whose type parameters cannot be compared. */
  generic: boolean;
  depth: number;
}

/** Prefix of a member that `compare-public-types.ts` adds per protected member. */
export const PROTECTED_MARKER = "protected ";

/** Recursive generic types can expand without end. */
const MAX_DEPTH = 40;

/** `CheckFlags.Readonly` in the TypeScript compiler. */
const MAPPED_READONLY = 8;

const INDEX_KEYS = ts.TypeFlags.String | ts.TypeFlags.Number |
  ts.TypeFlags.ESSymbol | ts.TypeFlags.TemplateLiteral;

export function compareShapes(
  checker: ts.TypeChecker,
  before: ts.Type,
  after: ts.Type,
  location: ts.Node,
): Map<ShapeBreakKind, string[]> {
  const walk = new ShapeWalk(checker, location);
  walk.run({
    before,
    after,
    path: "",
    position: "output",
    generic: false,
    depth: 0,
  });
  return walk.found;
}

class ShapeWalk {
  readonly found = new Map<ShapeBreakKind, string[]>();
  readonly #seen = new Map<ts.Type, Map<ts.Type, Set<string>>>();
  readonly #queue: Pair[] = [];

  constructor(
    readonly checker: ts.TypeChecker,
    readonly location: ts.Node,
  ) {}

  run(root: Pair): void {
    this.#queue.push(root);
    for (let index = 0; index < this.#queue.length; index++) {
      this.#visit(this.#queue[index]!);
    }
  }

  #report(kind: ShapeBreakKind, path: string, problem: string): void {
    const details = this.found.get(kind) ?? [];
    this.found.set(kind, details);
    const subject = path === "" ? "The type" : "`" + path + "`";
    details.push(`${subject} ${problem}`);
  }

  /** Whether this pair of types was not compared yet in this position. */
  #isNew(
    before: ts.Type,
    after: ts.Type,
    { position, generic }: Pair,
  ): boolean {
    const byAfter = this.#seen.get(before) ?? new Map<ts.Type, Set<string>>();
    this.#seen.set(before, byAfter);
    const visits = byAfter.get(after) ?? new Set<string>();
    byAfter.set(after, visits);
    const visit = `${position} ${generic}`;
    if (visits.has(visit)) return false;
    visits.add(visit);
    return true;
  }

  #visit(pair: Pair): void {
    const { before, after, path, position, depth } = pair;
    if (before === after) return;
    if (before.flags & ts.TypeFlags.Any) return;
    if (after.flags & ts.TypeFlags.Any) {
      if (position === "output") {
        this.#report(
          "became-any",
          path,
          "is now `any`, so callers lose type checking.",
        );
      }
      return;
    }
    if (!this.#isNew(before, after, pair)) return;
    if (depth > MAX_DEPTH) {
      this.#report("not-compared", path, "is nested too deeply to compare.");
      return;
    }
    const candidates = objectParts(after);
    const parts = objectParts(before);
    for (const part of parts) {
      const match = this.#counterpart(part, parts, candidates);
      if (match && match !== part) {
        this.#compareObjects({ ...pair, before: part, after: match });
      }
    }
  }

  /** Find the member of the new union that replaces a member of the old one. */
  #counterpart(
    part: ts.Type,
    parts: ts.Type[],
    candidates: ts.Type[],
  ): ts.Type | undefined {
    if (candidates.includes(part)) return part;
    if (candidates.length <= 1 && parts.length === 1) return candidates[0];
    const tags = this.#tags(part);
    const shared = candidates.map((candidate) =>
      [...this.#tags(candidate)].filter((tag) => tags.has(tag)).length
    );
    const most = Math.max(0, ...shared);
    const tagged = candidates.filter((_, index) => shared[index] === most);
    if (most > 0 && tagged.length === 1) return tagged[0];
    const name = declaredName(part);
    const named = candidates.filter((item) => declaredName(item) === name);
    if (name !== undefined && named.length === 1) return named[0];
    // A tag that no member has any more: this member is gone, and only a
    // project that writes the value depends on it. Assignability judges that.
    if (tags.size > 0 && most === 0) return undefined;
    // Nothing identifies it. A wrong guess reports too much, never too little.
    return this.#mostSimilar(part, parts, candidates);
  }

  #mostSimilar(
    part: ts.Type,
    parts: ts.Type[],
    candidates: ts.Type[],
  ): ts.Type | undefined {
    const names = (type: ts.Type) =>
      this.checker.getPropertiesOfType(type).map((item) => item.escapedName);
    const own = new Set(names(part));
    const difference = candidates.map((candidate) => {
      const others = names(candidate);
      const common = others.filter((name) => own.has(name)).length;
      return own.size + others.length - 2 * common;
    });
    const least = Math.min(...difference);
    const sameIndex = parts.indexOf(part);
    return difference[sameIndex] === least
      ? candidates[sameIndex]
      : candidates[difference.indexOf(least)];
  }

  /** Properties with one literal value, such as `type: "text"`. */
  #tags(type: ts.Type): Set<string> {
    const tags = new Set<string>();
    if (isExternal(type)) return tags;
    for (const property of this.checker.getPropertiesOfType(type)) {
      const value = this.#typeOf(property);
      if ((value.flags & ts.TypeFlags.Unit) === 0) continue;
      tags.add(`${property.name}=${this.checker.typeToString(value)}`);
    }
    return tags;
  }

  #typeOf(symbol: ts.Symbol): ts.Type {
    return this.checker.getTypeOfSymbolAtLocation(symbol, this.location);
  }

  #compareObjects(pair: Pair): void {
    if (isExternal(pair.before) || isExternal(pair.after)) {
      if (pair.before.symbol === pair.after.symbol) {
        this.#compareTypeArguments(pair);
      }
      return;
    }
    // A fluent interface returns itself with other arguments from each method.
    // Its declaration needs one comparison, not one for every instance.
    const target = genericTarget(pair.before);
    const other = genericTarget(pair.after);
    if (target && other) {
      this.#compareTypeArguments(pair);
      if (!this.#isNew(target, other, pair)) return;
    }
    this.#compareProperties(pair);
    this.#compareAccess(pair);
    for (const kind of [ts.SignatureKind.Call, ts.SignatureKind.Construct]) {
      this.#compareSignatures(pair, kind);
    }
    this.#compareIndexes(pair);
  }

  #compareIndexes(pair: Pair): void {
    const others = this.checker.getIndexInfosOfType(pair.after);
    const path = `${pair.path}[key]`;
    for (const info of this.checker.getIndexInfosOfType(pair.before)) {
      // `Partial<T>` with an open `T` has a key that depends on `T`.
      if ((info.keyType.flags & INDEX_KEYS) === 0) continue;
      // A string index covers every key but a symbol.
      const covering = (info.keyType.flags & ts.TypeFlags.ESSymbol) === 0
        ? ts.TypeFlags.String
        : ts.TypeFlags.ESSymbol;
      const other = others.find((item) => item.keyType === info.keyType) ??
        others.find((item) => (item.keyType.flags & covering) !== 0);
      if (!other) {
        this.#report("member-removed", path, "is gone.");
        continue;
      }
      if (
        pair.position === "output" && other.isReadonly && !info.isReadonly
      ) {
        this.#report("became-readonly", path, "is now `readonly`.");
      }
      this.#next(pair, info.type, other.type, path);
    }
  }

  #next(pair: Pair, before: ts.Type, after: ts.Type, path: string): void {
    this.#queue.push({ ...pair, before, after, path, depth: pair.depth + 1 });
  }

  /** `Promise<Old>` and `Promise<New>`: only the arguments are ours. */
  #compareTypeArguments(pair: Pair): void {
    const before = this.#typeArguments(pair.before);
    const after = this.#typeArguments(pair.after);
    if (isTuple(pair.before) && isTuple(pair.after)) {
      this.#compareElements(pair, before, after);
      return;
    }
    if (before.length !== after.length) return;
    before.forEach((type, index) =>
      this.#next(pair, type, after[index]!, pair.path)
    );
  }

  #compareElements(
    pair: Pair,
    before: readonly ts.Type[],
    after: readonly ts.Type[],
  ): void {
    const { max } = tupleLength(pair.after);
    if (max < tupleLength(pair.before).max) {
      this.#report("member-removed", `${pair.path}[${max}]`, "is gone.");
    }
    before.slice(0, after.length).forEach((type, index) =>
      this.#next(pair, type, after[index]!, `${pair.path}[${index}]`)
    );
  }

  #typeArguments(type: ts.Type): readonly ts.Type[] {
    const reference = type as ts.TypeReference;
    return reference.target ? this.checker.getTypeArguments(reference) : [];
  }

  #compareProperties(pair: Pair): void {
    const { before, after, path, position } = pair;
    // By escaped name: a property can be keyed by a unique symbol.
    const others = new Map(
      this.checker.getPropertiesOfType(after)
        .map((property) => [property.escapedName, property]),
    );
    for (const property of this.checker.getPropertiesOfType(before)) {
      const name = path === "" ? property.name : `${path}.${property.name}`;
      const type = this.#typeOf(property);
      const other = others.get(property.escapedName);
      if (!other) {
        this.#compareRemoved(pair, property, type, name);
        continue;
      }
      if (
        position === "output" && isReadonly(other) && !isReadonly(property)
      ) {
        this.#report("became-readonly", name, "is now `readonly`.");
      } else if (this.#acceptsLess(pair, property, other)) {
        this.#report("write-narrowed", name, "accepts fewer values.");
      }
      this.#next(pair, type, this.#typeOf(other), name);
    }
  }

  /** A removed property can still be covered by an index signature. */
  #compareRemoved(
    pair: Pair,
    property: ts.Symbol,
    type: ts.Type,
    name: string,
  ): void {
    const index = this.#indexFor(pair.after, property);
    if (!index) {
      // A protected member that became public loses only its marker.
      const isPublicNow = property.name.startsWith(PROTECTED_MARKER) &&
        pair.after.getProperty(property.name.slice(PROTECTED_MARKER.length));
      if (!isForbidden(property) && !isPublicNow) {
        this.#report("member-removed", name, "is gone.");
      }
      return;
    }
    const isOutput = pair.position === "output";
    if (isOutput && index.isReadonly && !isReadonly(property)) {
      this.#report("became-readonly", name, "is now `readonly`.");
    }
    this.#next(pair, type, index.type, name);
  }

  /** The index signature that still covers a removed property. */
  #indexFor(type: ts.Type, property: ts.Symbol): ts.IndexInfo | undefined {
    let covering = ts.TypeFlags.String;
    if (String(property.escapedName).startsWith("__@")) {
      covering = ts.TypeFlags.ESSymbol;
    } else if (String(Number(property.name)) === property.name) {
      covering |= ts.TypeFlags.Number;
    }
    return this.checker.getIndexInfosOfType(type)
      .find((info) => (info.keyType.flags & covering) !== 0);
  }

  /** A project can set a public property of a class instance. */
  #acceptsLess(pair: Pair, before: ts.Symbol, after: ts.Symbol): boolean {
    const isInstance = pair.before.symbol &&
      (pair.before.symbol.flags & ts.SymbolFlags.Class) !== 0;
    const isMethod = (before.flags & ts.SymbolFlags.Method) !== 0;
    if (!isInstance || isMethod || pair.generic || isReadonly(before)) {
      return false;
    }
    const type = this.#typeOf(before);
    const other = this.#typeOf(after);
    // Objects are compared by their members, and additions there are fine.
    return objectParts(type).length === 0 &&
      !this.checker.isTypeAssignableTo(type, other);
  }

  /** Report public members that only subclasses can still use. */
  #compareAccess({ before, after, path }: Pair): void {
    const had = new Set(
      this.checker.getPropertiesOfType(before).map(({ name }) => name),
    );
    for (const { name } of this.checker.getPropertiesOfType(after)) {
      if (!name.startsWith(PROTECTED_MARKER) || had.has(name)) continue;
      const member = name.slice(PROTECTED_MARKER.length);
      if (member !== "constructor" && !had.has(member)) continue; // New member.
      const label = path === "" ? member : `${path}.${member}`;
      this.#report("member-removed", label, "is now protected.");
    }
  }

  #compareSignatures(pair: Pair, kind: ts.SignatureKind): void {
    const before = this.checker.getSignaturesOfType(pair.before, kind);
    const after = this.checker.getSignaturesOfType(pair.after, kind);
    if (before.length === 0 || after.length === 0) return;
    for (const [index, signature] of before.entries()) {
      const problems = after.map((item) =>
        this.#signatureProblem(signature, item, pair)
      );
      const usable = after.filter((_, at) => problems[at] === undefined);
      const match = usable.length > 1
        ? this.#closestOverload(signature, usable, after[index])
        : usable[0];
      if (!match) {
        this.#report("parameters-changed", pair.path, problems[0]!);
      } else {
        this.#compareSignatureTypes(pair, signature, match);
      }
    }
  }

  /** Overloads can move, so pair them by what they accept. */
  #closestOverload(
    signature: ts.Signature,
    usable: ts.Signature[],
    sameIndex: ts.Signature | undefined,
  ): ts.Signature {
    const accepts = (from: ts.Signature, to: ts.Signature): boolean =>
      this.#pairParameters(from, to).every(([type, other]) =>
        this.checker.isTypeAssignableTo(type, other)
      );
    const text = signature.getDeclaration()?.getText();
    const same = usable.filter((item) =>
      text !== undefined && item.getDeclaration()?.getText() === text
    );
    const wider = usable.filter((item) => accepts(signature, item));
    const equal = wider.filter((item) => accepts(item, signature));
    const best = [same, equal, wider, usable].find((items) =>
      items.length > 0
    )!;
    return sameIndex && best.includes(sameIndex) ? sameIndex : best[0]!;
  }

  #signatureProblem(
    before: ts.Signature,
    after: ts.Signature,
    pair: Pair,
  ): string | undefined {
    const old = this.#arity(before);
    const now = this.#arity(after);
    if (now.max < old.max) {
      return `takes at most ${now.max} arguments, was ${
        old.max === Infinity ? "any number" : old.max
      }.`;
    }
    if (pair.position === "output" && now.min > old.min) {
      return `needs ${now.min} arguments, was ${old.min}.`;
    }
    const types = typeArity(before);
    const newTypes = typeArity(after);
    if (
      pair.position === "output" && types.max > 0 &&
      (newTypes.max < types.max || newTypes.min > types.min)
    ) {
      return "takes another number of type arguments.";
    }
    if (!isBivariant(before) && !isBivariant(after)) return;
    const generic = pair.generic || before.typeParameters ||
      after.typeParameters;
    const narrowed = this.#pairParameters(before, after).find((
      [type, other],
      index,
    ) => {
      // Two copies of `T` are never assignable, so go by the declaration.
      if (generic && sameParameter(before, after, index)) return false;
      // A project passes these arguments, or receives them in its own method.
      return pair.position === "output"
        ? !this.checker.isTypeAssignableTo(type, other)
        : !this.checker.isTypeAssignableTo(other, type);
    });
    if (!narrowed) return;
    const [, , name] = narrowed;
    return `has an incompatible type for parameter \`${name}\`.`;
  }

  #compareSignatureTypes(
    pair: Pair,
    before: ts.Signature,
    after: ts.Signature,
  ): void {
    const generic = pair.generic || !!before.typeParameters ||
      !!after.typeParameters;
    const flipped = pair.position === "output" ? "input" : "output";
    for (const [type, other, name] of this.#pairParameters(before, after)) {
      this.#next(
        { ...pair, generic, position: flipped },
        type,
        other,
        `${pair.path}(${name})`,
      );
    }
    if (pair.position === "output") {
      this.#compareAssertions({ ...pair, generic }, before, after);
      this.#compareTypeDefaults({ ...pair, generic }, before, after);
    }
    this.#next(
      { ...pair, generic },
      before.getReturnType(),
      after.getReturnType(),
      `${pair.path}()`,
    );
  }

  /** `f<T = string>(): T` returns the default when a call gives no `T`. */
  #compareTypeDefaults(
    pair: Pair,
    before: ts.Signature,
    after: ts.Signature,
  ): void {
    const params = before.typeParameters ?? [];
    for (const [index, param] of params.entries()) {
      const old = param.getDefault();
      const other = after.typeParameters?.[index];
      // Without type parameters, the result has one type that is compared.
      if (!old || !after.typeParameters) continue;
      const now = other?.getDefault();
      const isSame = now !== undefined &&
        (this.checker.isTypeAssignableTo(now, old) ||
          // `U = T`: two copies of `T` are never assignable.
          (params.includes(old as ts.TypeParameter) &&
            params.indexOf(old as ts.TypeParameter) ===
              after.typeParameters.indexOf(now as ts.TypeParameter)));
      if (isSame) this.#next(pair, old, now, `${pair.path}<${index}>`);
      else {
        const label = param.symbol.name;
        this.#report(
          "default-changed",
          pair.path,
          `has another default for type parameter \`${label}\`.`,
        );
      }
    }
  }

  /** `asserts x is T` returns `void`, so its return type says nothing. */
  #compareAssertions(
    pair: Pair,
    before: ts.Signature,
    after: ts.Signature,
  ): void {
    const old = this.checker.getTypePredicateOfSignature(before);
    if (!old) return;
    const now = this.checker.getTypePredicateOfSignature(after);
    const text = (item: ts.Signature) => item.getDeclaration()?.type?.getText();
    const isSame = now !== undefined && now.kind === old.kind &&
      now.parameterIndex === old.parameterIndex && !now.type === !old.type;
    const proves = isSame &&
      (!old.type || !now.type || text(before) === text(after) ||
        this.checker.isTypeAssignableTo(now.type, old.type));
    if (!proves) {
      this.#report("assertion-changed", pair.path, "proves less.");
    } else if (old.type && now.type) {
      this.#next(pair, old.type, now.type, `${pair.path}()`);
    }
  }

  /** The old and new type at each argument position that both accept. */
  #pairParameters(
    before: ts.Signature,
    after: ts.Signature,
  ): Array<[before: ts.Type, after: ts.Type, name: string]> {
    const old = this.#argumentTypes(before);
    const now = this.#argumentTypes(after);
    const pairs: Array<[ts.Type, ts.Type, string]> = [];
    // One position past the listed ones, where only rest parameters are left.
    const positions = Math.max(old.types.length, now.types.length) + 1;
    for (let index = 0; index < positions; index++) {
      const type = old.types[index] ?? old.rest;
      const other = now.types[index] ?? now.rest;
      if (!type || !other) break;
      const name = before.parameters[index] ?? before.parameters.at(-1);
      pairs.push([type, other, name?.name ?? "argument"]);
    }
    return pairs;
  }

  #argumentTypes(
    signature: ts.Signature,
  ): { types: ts.Type[]; rest?: ts.Type } {
    const types = signature.parameters.map((item) => this.#typeOf(item));
    const last = signature.parameters.at(-1)?.valueDeclaration;
    if (!last || !ts.isParameter(last) || !last.dotDotDotToken) {
      return { types };
    }
    const list = types.pop()!;
    if (isTuple(list) && tupleLength(list).max !== Infinity) {
      return { types: [...types, ...this.#typeArguments(list)] };
    }
    const rest = this.checker.getIndexTypeOfType(list, ts.IndexKind.Number);
    return { types, rest };
  }

  #arity(signature: ts.Signature): { min: number; max: number } {
    let min = 0;
    let max = 0;
    for (const parameter of signature.parameters) {
      const declaration = parameter.valueDeclaration;
      if (!declaration || !ts.isParameter(declaration)) {
        // Expanded from a rest tuple.
        max++;
      } else if (declaration.dotDotDotToken) {
        const rest = this.#typeOf(parameter);
        const length = tupleLength(rest);
        min += length.min;
        max += length.max;
      } else {
        max++;
        if (!declaration.questionToken && !declaration.initializer) min = max;
      }
    }
    return { min, max };
  }
}

function sameParameter(
  before: ts.Signature,
  after: ts.Signature,
  index: number,
): boolean {
  const [old, now] = [before, after].map((signature) =>
    signature.getDeclaration()?.parameters[index]?.type?.getText()
  );
  return old !== undefined && old === now;
}

function isTuple(type: ts.Type): boolean {
  const { target } = type as ts.TypeReference;
  return ((target?.objectFlags ?? 0) & ts.ObjectFlags.Tuple) !== 0;
}

function tupleLength(type: ts.Type): { min: number; max: number } {
  const target = (type as ts.TypeReference).target as ts.TupleType | undefined;
  if (!target || !(target.objectFlags & ts.ObjectFlags.Tuple)) {
    return { min: 0, max: Infinity };
  }
  const max = target.combinedFlags & ts.ElementFlags.Variable
    ? Infinity
    : target.fixedLength;
  return { min: target.minLength, max };
}

/** The generic class or interface that a type fills in. */
function genericTarget(type: ts.Type): ts.Type | undefined {
  const { target } = type as ts.TypeReference;
  return target === type ? undefined : target;
}

/** The object members of a type, without `undefined` and other primitives. */
function objectParts(type: ts.Type): ts.Type[] {
  const members = type.isUnion() ? type.types : [type];
  return members.filter((member) =>
    member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)
  );
}

/** `key?: never` only forbids the key, so nobody can be using it. */
function isForbidden({ declarations = [] }: ts.Symbol): boolean {
  return declarations.length > 0 &&
    declarations.every((declaration) =>
      ts.isPropertySignature(declaration) &&
      declaration.type?.kind === ts.SyntaxKind.NeverKeyword
    );
}

function typeArity(signature: ts.Signature): { min: number; max: number } {
  const params = signature.typeParameters ?? [];
  const required = params.filter((param) => !param.getDefault()).length;
  // A call can always leave out every type argument.
  return { min: Math.max(required, 1), max: params.length };
}

/** Declared by TypeScript or another package, such as `Promise` or `Map`. */
function isExternal(type: ts.Type): boolean {
  if (type.isIntersection()) return false;
  // `Partial`, `Pick` and `Readonly` come from TypeScript, their members do not.
  if ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped) return false;
  if (
    ((type as ts.TypeReference).target?.objectFlags ?? 0) & ts.ObjectFlags.Tuple
  ) {
    return true;
  }
  // `some`: the package adds methods to globals such as `Array`.
  return (type.symbol?.declarations ?? []).some((item) =>
    !/^\/(?:old|new|check)\b/.test(item.getSourceFile().fileName)
  );
}

function declaredName(type: ts.Type): string | undefined {
  const name = (type.aliasSymbol ?? type.symbol)?.name;
  return name?.startsWith("__") ? undefined : name;
}

function isReadonly(symbol: ts.Symbol): boolean {
  // `Readonly<T>` marks its properties here; the compiler has no public API.
  const { links } = symbol as { links?: { checkFlags?: number } };
  if ((links?.checkFlags ?? 0) & MAPPED_READONLY) return true;
  const declarations = symbol.declarations ?? [];
  if (declarations.length === 0) return false;
  return declarations.every((declaration) =>
    (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Readonly) !==
      0 ||
    (ts.isGetAccessor(declaration) && declarations.length === 1)
  );
}

/** TypeScript accepts narrower parameters for methods and constructors. */
function isBivariant(signature: ts.Signature): boolean {
  const kind = signature.getDeclaration()?.kind;
  return kind === ts.SyntaxKind.MethodSignature ||
    kind === ts.SyntaxKind.MethodDeclaration ||
    kind === ts.SyntaxKind.Constructor;
}
