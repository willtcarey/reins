/** The bytes a `Range` header asks for, inclusive (RFC 9110 §14). */
export interface ByteRange { start: number; end: number }

/**
 * The one range `header` asks for of a file of `size` bytes, its end clamped to the file's. Null asks for
 * the whole file: no header, a malformed one, or several ranges, which a server may answer whole.
 */
export function byteRange(header: string | null, size: number): ByteRange | "unsatisfiable" | null {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, first, last] = match;
  if (first === "") {
    if (last === "") return null;
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
}
