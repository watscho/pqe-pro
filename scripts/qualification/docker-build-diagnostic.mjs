import { createHash } from "node:crypto";

/** Raw stderr from the fixed private Docker build only; this is not a general log sanitizer. */
export function dockerBuildDiagnostic(command, arguments_, stderr) {
  if (
    command !== "docker" ||
    !Array.isArray(arguments_) ||
    !(arguments_[0] === "build" || (arguments_[0] === "buildx" && arguments_[1] === "build")) ||
    typeof stderr !== "string"
  ) {
    return undefined;
  }
  const maximumBytes = 64 * 1024;
  const original = Buffer.from(stderr, "utf8");
  let start = Math.max(0, original.byteLength - maximumBytes);
  // Keep a complete UTF-8 tail without retaining the potentially much larger original buffer.
  while (start < original.byteLength && (original[start] & 0xc0) === 0x80) {
    start++;
  }
  const contents = Buffer.from(original.subarray(start));
  return {
    path: "docker-build-failure.stderr.log",
    bytes: contents.byteLength,
    characters: contents.toString("utf8").length,
    sourceBytes: original.byteLength,
    maximumBytes,
    truncated: start > 0,
    selection: "tail",
    encoding: "utf8",
    sha256: createHash("sha256").update(contents).digest("hex"),
    contents,
  };
}
