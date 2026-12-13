import { randomInt, createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { anchorAt, ANCHOR_COUNT } from "./vendor/hashline/alphabet.ts";
import { HASH_PROBE_STRIDE, initHasher, lineChecksum } from "./vendor/hashline/hash.ts";
import { fmtRow, planEdit } from "./vendor/hashline/apply.ts";
import { resEdit } from "./vendor/hashline/resolve.ts";
import { scanMatchRange } from "./vendor/match-isolation.ts";
import { splitLines } from "./vendor/utils.ts";
import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { MAX_EDIT_BYTES } from "./sftp.ts";
import type { SshConnection } from "./transport.ts";

// Only complete, served lines are addressable. Offsets are UTF-8 bytes, not UTF-16 indices.
export interface Page { hash: string; start: number; raw: string; more: boolean; previousEnding: string }
export interface Patch { hash: string; start: number; end: number; replacement: string }
export type Change = { remove_from: string; remove_to: string; text: string }
	| { anchor: string; direction: "before" | "after"; text: string }
	| { replace_from: string; replace_to: string; match: string; replacement: string; allowEmbeddedMatch?: boolean };
interface Row { id: string; line: number; start: number; value: string; ending: string; previousEnding: string }
interface FileState { host: string; path: string; session: string; hash: string; rows: Map<number, Row> }
const PAGE_BYTES = 32768;
const MAX_ROWS = 16000;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const stale = () => new RemoteCallError("E_REMOTE_FILE_CHANGED", "[E_STALE_ANCHOR] Missing or changed range. Retry remote_read with anchors:true.");
const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function checkBytes(bytes: Buffer) {
	if (bytes.length > MAX_EDIT_BYTES) throw new RemoteCallError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB");
	if (!isUtf8(bytes) || bytes.includes(0)) throw new RemoteCallError("E_REMOTE_ENCODING", "Expected UTF-8 text");
}

export function localPage(bytes: Buffer, offset: number, limit: number): Page {
	checkBytes(bytes);
	let start = bytes.subarray(0, 3).equals(Buffer.from([239,187,191])) ? 3 : 0;
	for (let n = 1; n < offset; n++) {
		start = bytes.indexOf(10, start) + 1;
		if (!start || start >= bytes.length) throw new Error("Offset beyond EOF");
	}
	let end = start;
	for (let n = 0; n < limit && end < bytes.length; n++) {
		const lf = bytes.indexOf(10, end);
		const next = lf < 0 ? bytes.length : lf + 1;
		if (next - start > PAGE_BYTES) break;
		end = next;
	}
	if (end === start && start < bytes.length) throw new Error("Line exceeds 32 KiB anchor limit");
	return { hash: digest(bytes), start, raw: bytes.toString("utf8", start, end), more: end < bytes.length,
		previousEnding: offset === 1 ? "" : bytes[start-2] === 13 ? "\r\n" : "\n" };
}

export class AnchorStore {
	private readonly files = new Map<string, FileState>();
	private readonly owners = new Map<string, { file: FileState; row: Row }>();
	private cursor = randomInt(ANCHOR_COUNT);
	private issued = 0;
	private bytes = 0;

	private mint() {
		if (this.issued >= ANCHOR_COUNT) throw new Error("Anchor pool exhausted; reload the extension");
		this.issued++;
		this.cursor = (this.cursor + HASH_PROBE_STRIDE) % ANCHOR_COUNT;
		return anchorAt(this.cursor);
	}

	private drop(key: string) {
		const file = this.files.get(key);
		if (!file) return;
		for (const row of file.rows.values()) {
			this.owners.delete(row.id);
			this.bytes -= Buffer.byteLength(row.value);
		}
		this.files.delete(key);
	}

	clear() { for (const key of this.files.keys()) this.drop(key); }

	serve(session: string, host: string, path: string, offset: number, page: Page): string {
		if (!/^[a-f0-9]{64}$/.test(page.hash) || !Number.isSafeInteger(page.start) || page.start < 0 ||
			typeof page.raw !== "string" || Buffer.byteLength(page.raw) > PAGE_BYTES || /\r(?!\n)|\0/.test(page.raw) ||
			!["", "\n", "\r\n"].includes(page.previousEnding)) throw new Error("Invalid anchor page or unsupported text");
		const key = JSON.stringify([session, host, path]);
		if (this.files.get(key)?.hash !== page.hash) this.drop(key);
		const file = this.files.get(key) ?? { session, host, path, hash: page.hash, rows: new Map<number, Row>() };
		this.files.delete(key);
		this.files.set(key, file);
		let start = page.start, previousEnding = page.previousEnding;
		const lines = splitLines(page.raw);
		const rows = lines.map((line, index) => {
			const ending = line.endsWith("\r") ? "\r\n" : index < lines.length - 1 || page.raw.endsWith("\n") ? "\n" : "";
			const value = line.replace(/\r$/, "");
			const number = offset + index;
			let row = file.rows.get(number);
			if (!row) {
				row = { id: this.mint(), line: number, start, value, ending, previousEnding };
				file.rows.set(number, row);
				this.owners.set(row.id, { file, row });
				this.bytes += Buffer.byteLength(value);
			}
			previousEnding = ending;
			start += Buffer.byteLength(value + ending);
			return fmtRow(row.id, value);
		});
		while (this.owners.size > MAX_ROWS || this.bytes > MAX_CACHE_BYTES) {
			const oldest = this.files.keys().next().value!;
			this.drop(oldest);
			if (oldest === key) return this.serve(session, host, path, offset, page);
		}
		return rows.join("\n") + (page.more ? "\n\n[Continue with anchors:true, offset=" + (offset + rows.length) + "]" : "");
	}

	async plan(session: string, host: string, change: Change, signal?: AbortSignal) {
		await initHasher();
		const [from, to] = "anchor" in change ? [change.anchor, change.anchor] : "match" in change
			? [change.replace_from, change.replace_to] : [change.remove_from, change.remove_to];
		const a = this.owners.get(from), b = this.owners.get(to);
		if (!a || !b || a.file !== b.file || a.file.session !== session || a.file.host !== host || a.row.line > b.row.line) throw stale();
		const { file } = a;
		const rows: Row[] = [];
		for (let n = a.row.line; n <= b.row.line; n++) {
			const row = file.rows.get(n);
			if (!row) throw stale();
			rows.push(row);
		}
		const lines = rows.map(r => r.value), ids = rows.map(r => r.id);
		const served = new Map(rows.map(r => [r.id, lineChecksum(r.value)]));
		const first = a.row, last = b.row;
		const newline = first.ending || first.previousEnding || "\n";
		let start = first.start, end = last.start + Buffer.byteLength(last.value + last.ending);
		let replacement: string;
		if ("match" in change) {
			const { match, allowEmbeddedMatch } = change;
			if (!match || /[\r\n]/.test(match)) throw new Error("match must be a single nonempty line fragment");
			const scan = scanMatchRange({ lines, anchors: ids, matchText: match, firstLine: first.line });
			if (!scan.occurrences) throw new Error("No matches in range");
			if (scan.violations.length && !allowEmbeddedMatch) throw new Error("[E_MATCH_NOT_ISOLATED] Embedded match");
			if (scan.occurrences * Buffer.byteLength(change.replacement) > MAX_EDIT_BYTES) throw new Error("Replacement too large");
			replacement = rows.map(r => r.value.replaceAll(match, () => change.replacement.replace(/\r\n?|\n/g, r.ending || newline)) + r.ending).join("");
		} else {
			const input = resEdit({ remove_from: from, remove_to: to, text: change.text });
			const { resolved } = planEdit(lines.join("\n"), input, ids, { baseFileLines: lines, servedHashes: served, signal });
			const parts = resolved.content_lines;
			if ("anchor" in change) {
				if (!parts.length) throw new Error("Insert requires text");
				if (change.direction === "before") { end = start; replacement = parts.join(newline) + newline; }
				else { start = end; replacement = (last.ending ? "" : newline) + parts.join(newline) + last.ending; }
			} else if (!parts.length) {
				replacement = "";
				if (!last.ending) start -= first.previousEnding.length;
			} else {
				replacement = parts.map((v,i) => v + (i < parts.length - 1 ? rows[i]?.ending || newline :
					last.ending || (/[\r\n]$/.test(change.text) ? newline : ""))).join("");
			}
		}
		if (replacement.includes("\0") || Buffer.byteLength(replacement) > MAX_EDIT_BYTES) throw new Error("Invalid replacement");
		if (start === first.start && end > start && replacement === rows.map(r => r.value + r.ending).join("")) throw new Error("No changes");
		const patch = { hash: file.hash, start, end, replacement };
		const key = JSON.stringify([session, host, file.path]);
		const commit = (hash: string) => {
			// Only carry anchors across our own confirmed write. Concurrent reads or
			// external edits must never be rebased using stale byte coordinates.
			if (this.files.get(key) !== file || file.hash !== patch.hash) return;
			const size = Buffer.byteLength(replacement);
			const shift = size - (end - start);
			const removed = "anchor" in change ? 0 : rows.length;
			const lineShift = (replacement.match(/\n/g)?.length ?? 0) -
				(removed ? rows.filter(r => r.ending).length + Number(start < first.start) : 0);
			const kept = new Map<number, Row>();
			for (const row of file.rows.values()) {
				const rowEnd = row.start + Buffer.byteLength(row.value + row.ending);
				// A deletion at EOF can consume the preceding row's terminator.
				if ((removed && row.line >= first.line && row.line <= last.line) ||
					(row.start < start && rowEnd > start) || (!row.ending && rowEnd === start)) {
					this.owners.delete(row.id);
					this.bytes -= Buffer.byteLength(row.value);
					continue;
				}
				if (row.start >= end) {
					row.start += shift;
					row.line += lineShift;
					if (row.start === start + size) {
						row.previousEnding = replacement ? (replacement.endsWith("\r\n") ? "\r\n" : "\n") : first.previousEnding;
					}
				}
				kept.set(row.line, row);
			}
			file.hash = hash;
			file.rows = kept;
		};
		return { path: file.path, patch, offset: first.line, commit };
	}
}

export async function readAnchors(conn: SshConnection, path: string, offset: number, limit: number, signal: AbortSignal) {
	if (conn.facts.fileMode === "python") return await conn.runPythonFileOperation({ operation: "read", path, offset, limit, anchors: true }, signal) as Page;
	return localPage(await conn.editOperations(signal).readFile(path), offset, limit);
}

export async function applyPatch(conn: SshConnection, path: string, patch: Patch, signal: AbortSignal) {
	if (conn.facts.fileMode === "python") {
		const result = await conn.runPythonFileOperation({ operation: "edit", path, patch }, signal) as { hash?: string };
		if (!result?.hash || !/^[0-9a-f]{64}$/.test(result.hash)) {
			throw unknownRemoteFileOutcome(conn.facts.alias, "edit", new Error("No verified anchor edit response"));
		}
		return result.hash;
	}
	const ops = conn.editOperations(signal);
	const bytes = await ops.readFile(path);
	checkBytes(bytes);
	if (digest(bytes) !== patch.hash) throw stale();
	const updated = Buffer.concat([bytes.subarray(0, patch.start), Buffer.from(patch.replacement), bytes.subarray(patch.end)]);
	checkBytes(updated);
	if (bytes.equals(updated)) throw new Error("No changes");
	signal.throwIfAborted();
	await ops.writeFile(path, updated.toString("utf8"));
	return digest(updated);
}
