import { gunzipSync } from "node:zlib";

const maximumArchiveBytes = 64 * 1024 * 1024;
const maximumFileBytes = 16 * 1024 * 1024;

function field(header, offset, length) {
  const value = header.subarray(offset, offset + length);
  const end = value.indexOf(0);
  return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? value : value.subarray(0, end));
}

function octal(value) {
  if (!/^[0-7]+\0? *$/u.test(value)) {
    throw new Error("PACKAGE_TAR_NUMBER");
  }
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) {
    throw new Error("PACKAGE_TAR_NUMBER");
  }
  return number;
}

/** Parse the restricted npm-pack archive before writing any path; reject links, extensions and duplicates. */
export function packageArchive(compressed) {
  if (compressed.length > maximumArchiveBytes) {
    throw new Error("PACKAGE_ARCHIVE_SIZE");
  }
  const archive = gunzipSync(compressed, { maxOutputLength: maximumArchiveBytes });
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (offset + 1024 > archive.length || archive.subarray(offset).some((byte) => byte !== 0)) {
        throw new Error("PACKAGE_TAR_TRAILING_DATA");
      }
      return files;
    }
    const expected = octal(field(header, 148, 8));
    let checksum = 0;
    for (let index = 0; index < 512; index++) {
      checksum += index >= 148 && index < 156 ? 32 : header[index];
    }
    if (checksum !== expected) {
      throw new Error("PACKAGE_TAR_CHECKSUM");
    }
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const path = prefix ? `${prefix}/${name}` : name;
    const type = header[156];
    const size = octal(field(header, 124, 12));
    if (
      !path.startsWith("package/") ||
      path.includes("\\") ||
      [...path].some(
        (character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127,
      ) ||
      path.split("/").some((part) => part === "." || part === ".." || part === "") ||
      (type !== 0 && type !== 48) ||
      size > maximumFileBytes ||
      offset + 512 + size > archive.length ||
      files.size >= 4096 ||
      files.has(path.slice(8))
    ) {
      throw new Error("PACKAGE_TAR_ENTRY");
    }
    files.set(path.slice(8), archive.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("PACKAGE_TAR_TRUNCATED");
}
