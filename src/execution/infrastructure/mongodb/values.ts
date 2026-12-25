import { Binary, Decimal128, ObjectId, UUID } from "bson";
import { unusable } from "./failure.ts";

export const parameterTypes = ["objectId", "date", "uuid", "decimal", "long"] as const;
/** What a text or a number from the loader becomes in the database; without a type it stays. */
export type MongodbParameterType = (typeof parameterTypes)[number];
export type MongodbScalar = string | number | boolean | null;

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const decimalText = /^([+-]?)(\d+)(?:\.(\d*))?(?:E([+-]?\d+))?$/iu;
const isoDate =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
const longLimit = 2n ** 63n;
/** Longer numbers are possible in `Decimal128`, but only as an exponent with a few digits. */
const maximumZeros = 64;

/** Returns `undefined` for a value that does not have the form of its type. */
export function typed(value: MongodbScalar, type: MongodbParameterType | undefined): unknown {
  if (type === undefined || value === null) {
    return typeof value === "number" && !Number.isFinite(value) ? undefined : value;
  }
  const text = String(value);
  switch (type) {
    case "objectId":
      return /^[0-9a-f]{24}$/iu.test(text) ? new ObjectId(text) : undefined;
    case "uuid":
      return uuidText.test(text) ? new UUID(text) : undefined;
    case "date": {
      const date = new Date(isoDate.test(text) ? text : Number.NaN);
      return Number.isNaN(date.getTime()) || !existingDay(text.slice(0, 10)) ? undefined : date;
    }
    case "decimal":
      try {
        return decimalText.test(text) ? Decimal128.fromString(text) : undefined;
      } catch {
        return undefined; // More than 34 digits would be rounded.
      }
    case "long": {
      const long = /^-?\d{1,19}$/u.test(text) ? BigInt(text) : longLimit;
      return long >= -longLimit && long < longLimit ? long : undefined;
    }
  }
}

/** JavaScript reads 30 February as 2 March. */
function existingDay(day: string): boolean {
  const date = new Date(day);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

/** `Decimal128` prints large and tiny numbers with an exponent; money is read digit by digit. */
function decimal(text: string): string | undefined {
  const [match, sign = "", whole = "", fraction = "", exponent = "0"] =
    decimalText.exec(text) ?? [];
  const shift = Number(exponent);
  if (match === undefined || Math.abs(shift) > maximumZeros) {
    return undefined;
  }
  if (shift === 0) {
    return text;
  }
  const digits = whole + fraction;
  const point = whole.length + shift;
  const padded = digits.padStart(digits.length + Math.max(0, 1 - point), "0");
  const cut = Math.max(1, point);
  const left = padded
    .slice(0, cut)
    .padEnd(cut, "0")
    .replace(/^0+(?=\d)/u, "");
  const right = padded.slice(cut);
  return `${sign === "-" ? "-" : ""}${left}${right && `.${right}`}`;
}

function nameOf(value: object): string {
  const name: unknown = Reflect.get(value, "_bsontype");
  return typeof name === "string" ? name : value.constructor.name;
}

/**
 * A document of the database as plain JSON data. Exact numbers and identifiers become text. A value
 * without an honest JSON form fails the call instead of changing silently.
 */
export function plainValue(value: unknown): unknown {
  let plain: unknown;
  if (value === null || value === undefined) {
    return null;
  } else if (typeof value === "string" || typeof value === "boolean") {
    return value;
  } else if (typeof value === "number") {
    plain = Number.isFinite(value) ? value : undefined;
  } else if (typeof value === "bigint") {
    return value.toString();
  } else if (Array.isArray(value)) {
    return value.map(plainValue);
  } else if (value instanceof Date) {
    plain = Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  } else if (value instanceof ObjectId) {
    return value.toHexString();
  } else if (value instanceof Decimal128) {
    plain = decimal(value.toString());
  } else if (value instanceof Binary) {
    plain = value.sub_type === Binary.SUBTYPE_UUID ? value.toUUID().toString() : undefined;
  } else if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]: [string, unknown]) => [key, plainValue(item)]),
    );
  }
  if (plain === undefined) {
    const name = typeof value === "object" ? nameOf(value) : typeof value;
    throw unusable(`MONGODB_VALUE_UNSUPPORTED: ${name}`);
  }
  return plain;
}
