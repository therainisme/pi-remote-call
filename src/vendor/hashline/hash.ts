import { initHasher, canon, hashSource, lineChecksum } from "./hasher.ts";
export { canon, hashSource, lineChecksum };
import { HASH_LEN, ANCHOR_COUNT, HASH_CLASS, HASH_RUN } from "./alphabet.ts";
export { initHasher, HASH_LEN, HASH_CLASS, HASH_RUN };

export const ANCHOR_LEN = HASH_LEN;

export const HASH_SEP = "│";

export const HASH_SPACE = ANCHOR_COUNT;
export const MAX_HASH_LINES = HASH_SPACE;

export const HASH_PROBE_STRIDE = 836286;

export const HL_PREFIX_PLUS_RE = new RegExp(
	`^\\+${HASH_RUN}│`,
);
export const HL_PREFIX_MINUS_RE = new RegExp(
	`^-(?:${HASH_RUN}│| {${ANCHOR_LEN}}│)`,
);

export const HL_BARE_PREFIX_RE = new RegExp(`^\\s*(${HASH_RUN})│`);

export type RowPrefixKind = "bare" | "plus" | "minus";

export type StrippedRow = {
	text: string;
	kind: RowPrefixKind | null;
	hash: string | undefined;
};

export function stripRowPrefix(line: string): StrippedRow {
	const bare = line.match(HL_BARE_PREFIX_RE);
	if (bare) {
		return { text: line.slice(bare[0].length), kind: "bare", hash: bare[1] };
	}
	const plus = line.match(HL_PREFIX_PLUS_RE);
	if (plus) {
		return { text: line.slice(plus[0].length), kind: "plus", hash: plus[1] };
	}
	const minus = line.match(HL_PREFIX_MINUS_RE);
	if (minus) {
		return { text: line.slice(minus[0].length), kind: "minus", hash: minus[1] };
	}
	return { text: line, kind: null, hash: undefined };
}
