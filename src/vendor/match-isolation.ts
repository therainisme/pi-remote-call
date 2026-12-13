export const MAX_ISOLATION_ROWS = 3;

const IDENTIFIER_CHAR_RE = /^[\p{ID_Continue}$]$/u;
const DOLLAR_SIGN = 0x24;

export type IsolationSide = "before" | "after" | "both";

export interface IsolationViolation {
  readonly line: number;
  readonly column: number;
  readonly side: IsolationSide;
  readonly identifier: string;
  readonly lineText: string;
  readonly anchor: string;
}

export interface MatchScan {
  readonly occurrences: number;
  readonly violations: readonly IsolationViolation[];
}

function codePointBefore(text: string, index: number): number | undefined {
  if (index <= 0) return undefined;
  const low = text.charCodeAt(index - 1);
  if (index >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
  }
  return low;
}

export function isIdentifierChar(codePoint: number | undefined): boolean {
  if (codePoint === undefined) return false;
  if (codePoint === DOLLAR_SIGN) return true;
  return IDENTIFIER_CHAR_RE.test(String.fromCodePoint(codePoint));
}

function identifierStart(line: string, index: number): number {
  let start = index;
  for (;;) {
    const previous = codePointBefore(line, start);
    if (!isIdentifierChar(previous)) return start;
    start -= previous! > 0xffff ? 2 : 1;
  }
}

function identifierEnd(line: string, index: number): number {
  let end = index;
  for (;;) {
    const next = line.codePointAt(end);
    if (!isIdentifierChar(next)) return end;
    end += next! > 0xffff ? 2 : 1;
  }
}

function codePointColumn(line: string, index: number): number {
  return [...line.slice(0, index)].length + 1;
}

function sideOf(leftGlued: boolean, rightGlued: boolean): IsolationSide {
  if (leftGlued && rightGlued) return "both";
  return leftGlued ? "before" : "after";
}

function violationAt(
  line: string,
  found: number,
  matchText: string,
): { side: IsolationSide; identifier: string } | undefined {
  const end = found + matchText.length;
  const leftGlued = isIdentifierChar(codePointBefore(line, found)) && isIdentifierChar(matchText.codePointAt(0));
  const rightGlued = isIdentifierChar(line.codePointAt(end)) && isIdentifierChar(codePointBefore(matchText, matchText.length));
  if (!leftGlued && !rightGlued) return undefined;
  return {
    side: sideOf(leftGlued, rightGlued),
    identifier: line.slice(identifierStart(line, found), identifierEnd(line, end)),
  };
}

export function scanMatchRange(input: {
  lines: readonly string[];
  anchors: readonly string[];
  matchText: string;
  firstLine: number;
}): MatchScan {
  if (input.matchText.length === 0) return { occurrences: 0, violations: [] };
  let occurrences = 0;
  const violations: IsolationViolation[] = [];
  for (let offset = 0; offset < input.lines.length; offset += 1) {
    const line = input.lines[offset]!;
    let cursor = 0;
    for (;;) {
      const found = line.indexOf(input.matchText, cursor);
      if (found < 0) break;
      cursor = found + input.matchText.length;
      occurrences += 1;
      // Remote adapter only needs a yes/no answer; still count all occurrences.
      if (violations.length) continue;
      const violation = violationAt(line, found, input.matchText);
      if (violation === undefined) continue;
      violations.push({
        line: input.firstLine + offset,
        column: codePointColumn(line, found),
        side: violation.side,
        identifier: violation.identifier,
        lineText: line,
        anchor: input.anchors[offset]!,
      });
    }
  }
  return { occurrences, violations };
}
