/** GitHub's own tools refuse lockfiles above this size, to bound parsing work. */
export const MAX_FILE_BYTES = 1 << 20;

const LAST_ONE_BYTE = 0x7f;
const LAST_TWO_BYTE = 0x7ff;
const LAST_THREE_BYTE = 0xffff;
const HEX_DIGITS: ReadonlySet<string> = new Set('0123456789abcdefABCDEF');
const FULL_SHA_LENGTHS: readonly number[] = [40, 64];
const SHORT_SHA_LENGTH = 12;

const UTF8_WIDTHS = [
  [LAST_ONE_BYTE, 1],
  [LAST_TWO_BYTE, 2],
  [LAST_THREE_BYTE, 3],
] as const;
const MAX_UTF8_WIDTH = 4;

export function codePoint(char: string): number {
  return char.codePointAt(0) ?? 0;
}

export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = codePoint(char);
    bytes += UTF8_WIDTHS.find(([last]) => code <= last)?.[1] ?? MAX_UTF8_WIDTH;
  }
  return bytes;
}

export function exceedsMaxFileSize(text: string): boolean {
  // Every UTF-16 unit takes at least one UTF-8 byte, so long texts need no count.
  return text.length > MAX_FILE_BYTES || utf8Length(text) > MAX_FILE_BYTES;
}

/**
 * Orders strings by code point, which is the byte order Go sorts by. The
 * default JavaScript order differs for characters outside the basic plane.
 */
export function compareCodePoints(a: string, b: string): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) {
      return (a.codePointAt(i) ?? 0) - (b.codePointAt(i) ?? 0);
    }
  }
  return a.length - b.length;
}

export function sorted(values: Iterable<string>): string[] {
  return [...values].sort(compareCodePoints);
}

export function isHex(text: string): boolean {
  return [...text].every((char) => HEX_DIGITS.has(char));
}

/** Whether `text` has the shape of a full SHA-1 or SHA-256 commit hash. */
export function isFullSha(text: string): boolean {
  return FULL_SHA_LENGTHS.includes(text.length) && isHex(text);
}

export function shortSha(sha: string): string {
  return sha.slice(0, SHORT_SHA_LENGTH);
}

const LAST_C0_CONTROL = 0x1f;
const DELETE = 0x7f;

export function hasControlCharacters(text: string): boolean {
  return [...text].some((char) => {
    const code = codePoint(char);
    return code <= LAST_C0_CONTROL || code === DELETE;
  });
}

/** YAML 1.1 line breaks that YAML 1.2 reads as ordinary characters. */
export const LEGACY_LINE_BREAKS: readonly string[] = ['\u0085', '\u2028', '\u2029'];

export function hasLegacyLineBreak(text: string): boolean {
  return LEGACY_LINE_BREAKS.some((char) => text.includes(char));
}

/** Renders a value taken from a file for an error message. */
export function quote(text: string): string {
  return JSON.stringify(text);
}
