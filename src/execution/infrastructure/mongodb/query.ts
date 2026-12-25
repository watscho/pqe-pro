import { calculateObjectSize, type Document } from "bson";
import type { Schema } from "../../domain/query-model.ts";
import { unusable } from "./failure.ts";
import { parameterTypes, typed, type MongodbParameterType, type MongodbScalar } from "./values.ts";

const maximumQueryBytes = 16384;
const maximumDepth = 32;
const maximumStages = 32;

/** Marks the place of one value, or of one list of values, in a registered query. */
export interface MongodbParameter {
  readonly name: string;
  readonly type: MongodbParameterType | undefined;
}
class Place implements MongodbParameter {
  readonly name: string;
  readonly type: MongodbParameterType | undefined;
  constructor(name: string, type?: MongodbParameterType) {
    if (!/^[a-zA-Z]\w{0,63}$/u.test(name) || (type && !parameterTypes.includes(type))) {
      throw new Error("INVALID_MONGODB_PARAMETER");
    }
    this.name = name;
    this.type = type;
    Object.freeze(this);
  }
}
export function param(name: string, type?: MongodbParameterType): MongodbParameter {
  return new Place(name, type);
}

export type MongodbDocument = Readonly<Record<string, unknown>>;
interface VariantBase {
  readonly id: string;
  readonly collection: string;
  readonly parameters: Schema<Readonly<Record<string, unknown>>>;
  /** Describes one document after its values have become plain JSON. */
  readonly row: Schema<unknown>;
  readonly maxRows: number;
  readonly maxBytes: number;
}
export type MongodbVariant = VariantBase &
  (
    | {
        readonly find: MongodbDocument;
        readonly project?: MongodbDocument;
        readonly sort?: MongodbDocument;
        readonly aggregate?: undefined;
      }
    | { readonly aggregate: readonly MongodbDocument[]; readonly find?: undefined }
  );

/** The name of a collection, which a tenant may replace by its own view. */
class Collection {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}
/** `literal` keeps a text such as "$price" from being read as the name of a field. */
class Slot {
  readonly parameter: MongodbParameter;
  readonly literal: boolean;
  constructor(parameter: MongodbParameter, literal: boolean) {
    this.parameter = parameter;
    this.literal = literal;
  }
}

/**
 * How the server reads a place. In a filter a value is only compared. In an expression a text that
 * begins with `$` names a field. `plain` takes numbers as they are, and `fixed` takes no parameter.
 */
type Position = "filter" | "expression" | "plain" | "fixed";
const javascript: ReadonlySet<string> = new Set(["$where", "$function", "$accumulator"]);

export class CompiledQuery {
  /** Every collection that the query reads. */
  readonly collections: ReadonlySet<string>;
  readonly #label: string;
  readonly #parameters = new Map<string, MongodbParameter>();
  readonly #command: Readonly<Record<string, unknown>>;

  constructor(variant: MongodbVariant) {
    this.#label = variant.id;
    const names = new Set<string>();
    this.collections = names;
    const limit = variant.maxRows + 1;
    // A batch above the limit makes the server close the cursor with its first answer. A view does
    // not accept `singleBatch`.
    const batchSize = limit + 1;
    if (variant.aggregate) {
      this.#command = {
        aggregate: this.#collection(variant.collection, names),
        pipeline: [...this.#pipeline(variant.aggregate, names, 0), { $limit: limit }],
        cursor: { batchSize },
      };
    } else {
      this.#command = {
        find: this.#collection(variant.collection, names),
        filter: this.#read(variant.find, "filter", names, 0),
        ...(variant.project && {
          projection: this.#read(variant.project, "expression", names, 0),
        }),
        ...(variant.sort && { sort: this.#read(variant.sort, "plain", names, 0) }),
        limit,
        batchSize,
      };
    }
    const sample = this.#bind(
      this.#command,
      () => null,
      (name) => name,
    );
    if (calculateObjectSize(sample as Document) > maximumQueryBytes) {
      throw this.#refuse("above 16384 bytes");
    }
  }

  /** The command for one call. `values` were parsed by the schema of the variant. */
  command(
    values: Readonly<Record<string, MongodbScalar | readonly MongodbScalar[]>>,
    view: (collection: string) => string,
  ): Document {
    const bound = new Map<string, unknown>();
    for (const { name, type } of this.#parameters.values()) {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      if (value === undefined) {
        throw unusable(`MONGODB_PARAMETER_MISSING: ${this.#label} ${name}`);
      }
      const list = typeof value === "object" && value !== null;
      const items = (list ? value : [value]).map((item) => typed(item, type));
      if (items.includes(undefined)) {
        throw unusable(`MONGODB_PARAMETER_INVALID: ${this.#label} ${name}`);
      }
      bound.set(name, list ? items : items[0]);
    }
    if (Object.keys(values).some((name) => !bound.has(name))) {
      // A value without a place would silently not filter.
      throw unusable(`MONGODB_PARAMETER_UNUSED: ${this.#label}`);
    }
    return this.#bind(this.#command, ({ name }) => bound.get(name), view) as Document;
  }

  #refuse(reason: string): Error {
    return new Error(`MONGODB_QUERY_REFUSED: ${this.#label} ${reason}`);
  }

  #collection(value: unknown, names: Set<string>): Collection {
    if (typeof value !== "string" || !collectionName.test(value)) {
      throw this.#refuse("needs the name of a collection");
    }
    names.add(value);
    return new Collection(value);
  }

  #pipeline(value: unknown, names: Set<string>, depth: number): unknown[] {
    if (!Array.isArray(value) || value.length > maximumStages) {
      throw this.#refuse("needs a list of at most 32 stages");
    }
    return value.map((stage: unknown) => {
      const [entry, ...more] = isDocument(stage) ? Object.entries(stage) : [];
      if (!entry || more.length > 0) {
        throw this.#refuse("has a stage without exactly one operator");
      }
      const [name, content] = entry;
      return { [name]: this.#stage(name, content, names, depth + 1) };
    });
  }

  /** A closed list: a new stage of a later version may write or read somewhere else. */
  #stage(name: string, content: unknown, names: Set<string>, depth: number): unknown {
    switch (name) {
      case "$match":
        return this.#read(content, "filter", names, depth);
      case "$addFields":
      case "$bucket":
      case "$bucketAuto":
      case "$group":
      case "$project":
      case "$replaceRoot":
      case "$replaceWith":
      case "$set":
      case "$setWindowFields":
      case "$sortByCount":
        return this.#read(content, "expression", names, depth);
      case "$limit":
      case "$skip":
      case "$sort":
        return this.#read(content, "plain", names, depth);
      case "$count":
      case "$unset":
      case "$unwind":
        return this.#read(content, "fixed", names, depth);
      case "$facet":
        return this.#parts(content, name, (_, part) => this.#pipeline(part, names, depth + 1));
      case "$unionWith":
        if (typeof content === "string") {
          return this.#collection(content, names);
        }
        return this.#parts(content, name, (key, part) =>
          key === "coll"
            ? this.#collection(part, names)
            : key === "pipeline"
              ? this.#pipeline(part, names, depth + 1)
              : this.#read(part, "fixed", names, depth + 1),
        );
      case "$lookup":
      case "$graphLookup":
        return this.#parts(content, name, (key, part) => {
          switch (key) {
            case "from":
              return this.#collection(part, names);
            case "pipeline":
              return this.#pipeline(part, names, depth + 1);
            case "restrictSearchWithMatch":
              return this.#read(part, "filter", names, depth + 1);
            case "let":
            case "startWith":
              return this.#read(part, "expression", names, depth + 1);
            default:
              return this.#read(part, "fixed", names, depth + 1);
          }
        });
      default:
        throw this.#refuse(name);
    }
  }

  #parts(
    content: unknown,
    name: string,
    read: (key: string, part: unknown) => unknown,
  ): Readonly<Record<string, unknown>> {
    if (!isDocument(content)) {
      throw this.#refuse(name);
    }
    return Object.fromEntries(Object.entries(content).map(([key, part]) => [key, read(key, part)]));
  }

  #read(value: unknown, place: Position, names: Set<string>, depth: number): unknown {
    if (depth > maximumDepth) {
      throw this.#refuse("is nested too deeply");
    }
    if (value instanceof Place) {
      const known = this.#parameters.get(value.name);
      if (place === "fixed" || (known && known.type !== value.type)) {
        throw this.#refuse(`cannot take the parameter ${value.name} here`);
      }
      this.#parameters.set(value.name, value);
      return new Slot(value, place === "expression");
    }
    if (Array.isArray(value)) {
      return value.map((item: unknown) => this.#read(item, place, names, depth + 1));
    }
    if (isDocument(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => {
          if (javascript.has(key)) {
            throw this.#refuse(key);
          }
          return [key, this.#read(item, placeUnder(key, place), names, depth + 1)];
        }),
      );
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      value instanceof RegExp ||
      (value instanceof Date && !Number.isNaN(value.getTime()))
    ) {
      return value;
    }
    throw this.#refuse(`holds a value of the type ${typeof value}`);
  }

  #bind(
    value: unknown,
    parameter: (parameter: MongodbParameter) => unknown,
    view: (collection: string) => string,
  ): unknown {
    if (value instanceof Slot) {
      const bound = parameter(value.parameter);
      return value.literal ? { $literal: bound } : bound;
    }
    if (value instanceof Collection) {
      return view(value.name);
    }
    if (Array.isArray(value)) {
      return value.map((item: unknown) => this.#bind(item, parameter, view));
    }
    if (isDocument(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.#bind(item, parameter, view)]),
      );
    }
    return value;
  }
}

/** Names such as `system.users` belong to the server. */
export const collectionName = /^(?!system\.)[^$\0]{1,120}$/u;

function placeUnder(key: string, place: Position): Position {
  if (place === "filter" && key === "$expr") {
    return "expression";
  }
  if (place === "expression" && key === "$literal") {
    return "plain";
  }
  return place === "expression" && key === "$elemMatch" ? "filter" : place;
}

function isDocument(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
