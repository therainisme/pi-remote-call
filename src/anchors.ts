import { randomInt, createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { anchorAt, ANCHOR_COUNT } from "./vendor/hashline/alphabet.ts";
import { HASH_PROBE_STRIDE, initHasher, lineChecksum } from "./vendor/hashline/hash.ts";
import { fmtRow, planEdit } from "./vendor/hashline/apply.ts";
import { resEdit } from "./vendor/hashline/resolve.ts";
import { splitLines } from "./vendor/utils.ts";
import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { MAX_EDIT_BYTES } from "./sftp.ts";
import type { SshConnection } from "./transport.ts";

// Only complete, served lines are addressable. Offsets are UTF-8 bytes, not UTF-16 indices.
export interface Page { hash: string; start: number; raw: string; more: boolean; previousEnding: string }
interface Span { start: number; end: number; replacement: string }
export interface Patch { hash: string; spans: Span[] }
export type Change = { remove_from: string; remove_to: string; text: string };
interface Row { page: number; id: string; line: number; start: number; value: string; ending: string; previousEnding: string }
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
	private serial = 0;
	private readonly pages = new Map<number, Set<string>>();
	private touch(row: Row, page: number) {
		const old = this.pages.get(row.page);
		old?.delete(row.id);
		if (!old?.size) this.pages.delete(row.page);
		row.page = page;
		if (!this.pages.has(page)) this.pages.set(page, new Set());
		this.pages.get(page)!.add(row.id);
	}
	private forget(row: Row) {
		this.owners.delete(row.id);
		const group = this.pages.get(row.page);
		group?.delete(row.id);
		if (!group?.size) this.pages.delete(row.page);
		this.bytes -= Buffer.byteLength(row.value);
	}
	private trim() {
		while (this.owners.size > MAX_ROWS || this.bytes > MAX_CACHE_BYTES) {
			const group = this.pages.values().next().value!;
			for (const id of group) {
				const { file, row } = this.owners.get(id)!;
				file.rows.delete(row.line);
				this.forget(row);
				if (!file.rows.size) this.files.delete(JSON.stringify([file.session, file.host, file.path]));
			}
		}
	}
	position(session: string, host: string, path: string, id: string) {
		const ref = this.owners.get(id);
		if (!ref || ref.file.host !== host || ref.file.session !== session || ref.file.path !== path) throw stale();
		return { line: ref.row.line, hash: ref.file.hash };
	}
	removeFile(session:string,host:string,path:string) { this.drop(JSON.stringify([session,host,path])); }
	removeHost(host: string) {
		for (const [key, file] of this.files) if (file.host === host) this.drop(key);
	}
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
			this.forget(row);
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
		const pageId = ++this.serial;
		const rows = lines.map((line, index) => {
			const ending = line.endsWith("\r") ? "\r\n" : index < lines.length - 1 || page.raw.endsWith("\n") ? "\n" : "";
			const value = line.replace(/\r$/, "");
			const number = offset + index;
			let row = file.rows.get(number);
			if (!row) {
				row = { page: pageId, id: this.mint(), line: number, start, value, ending, previousEnding };
				file.rows.set(number, row);
				this.owners.set(row.id, { file, row });
				this.bytes += Buffer.byteLength(value);
			}
			this.touch(row, pageId);
			previousEnding = ending;
			start += Buffer.byteLength(value + ending);
			return fmtRow(row.id, value);
		});
		this.trim();
		return rows.join("\n") + (page.more ? "\n\n[Continue with anchors:true, offset=" + (offset + rows.length) + "]" : "");
	}

	private range(session: string, host: string, change: Change, signal?: AbortSignal) {
		const { remove_from: from, remove_to: to } = change;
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
		const start = first.start;
		const end = last.start + Buffer.byteLength(last.value + last.ending);
		const input = resEdit({ remove_from: from, remove_to: to, text: change.text });
		const { resolved } = planEdit(lines.join("\n"), input, ids, { baseFileLines: lines, servedHashes: served, signal });
		const parts = resolved.content_lines;
		const replacement = parts.map((v, i) => v + (i < parts.length - 1 ? rows[i]?.ending || newline :
			last.ending || (/[\r\n]$/.test(change.text) ? newline : ""))).join("");
		if (replacement.includes("\0") || Buffer.byteLength(replacement) > MAX_EDIT_BYTES) throw new Error("Invalid replacement");
		if (replacement === rows.map(r => r.value + r.ending).join("")) throw new Error("No changes");
		return { file, first, last, start, end, replacement, old: rows.map(r => r.value + r.ending).join("") };
	}

	async plan(session: string, host: string, change: Change | Change[], signal?: AbortSignal) {
		await initHasher();
		const edits = Array.isArray(change) ? change : [change];
		if (!edits.length || edits.length > 64) throw new Error("Expected 1–64 anchor ranges");
		let total = 0;
		const ranges = edits.map(edit => {
			const range = this.range(session, host, edit, signal);
			total += Buffer.byteLength(range.replacement);
			if (total > MAX_EDIT_BYTES) throw new Error("Replacement exceeds 8 MiB");
			return range;
		}).sort((a, b) => a.start - b.start);
		const { file, first } = ranges[0];
		// Coalesce adjacent ranges before deciding which terminator belongs to
		// a deleted final line. All coordinates are in the original revision.
		const groups: typeof ranges = [];
		for (const range of ranges) {
			if (range.file !== file) throw stale();
			const prev = groups.at(-1);
			if (prev && prev.last.line >= range.first.line) throw new Error("Overlapping anchor ranges");
			if (prev && prev.end === range.start) {
				prev.end = range.end;
				prev.last = range.last;
				prev.replacement += range.replacement;
				prev.old += range.old;
			} else groups.push(range);
		}
		const tail = groups.at(-1)!;
		if (!tail.last.ending && !ranges.at(-1)!.replacement) {
			if (tail.replacement) tail.replacement = tail.replacement.replace(/\r?\n$/, "");
			else {
				tail.start -= tail.first.previousEnding.length;
				tail.old = tail.first.previousEnding + tail.old;
			}
		}
		const patch: Patch = { hash: file.hash, spans: groups.map(({ start, end, replacement }) => ({ start, end, replacement })) };
		const key = JSON.stringify([session, host, file.path]);
		const inverse = (hash: string): Patch => {
			let shift = 0;
			return { hash, spans: groups.map(g => {
				const start = g.start + shift, end = start + Buffer.byteLength(g.replacement);
				shift += end - start - (g.end - g.start);
				return { start, end, replacement: g.old };
			}) };
		};
		const commit = (hash: string) => {
			if (this.files.get(key) !== file || file.hash !== patch.hash) return "";
			const originals = [...file.rows.values()].sort((a,b) => a.line - b.line);
			const kept = new Map<number, Row>();
			let byteShift = 0, lineShift = 0, index = 0;
			const preview: Row[] = [];
			const hunks: { line: number; old: string; rows: Row[]; after: number }[] = [];
			let limited = false;
			let budget = 4096;
			for (const { start, end, first, last, replacement, old } of groups) {
				const page = ++this.serial;
				const hunk = { line: first.line + lineShift, rows: [] as Row[], old: start < first.start ? old.slice(first.previousEnding.length) : old, after: 0 };
				hunks.push(hunk);
				while (index < originals.length && originals[index].line <= last.line) {
					const row = originals[index++];
					if (row.line >= first.line || row.start + Buffer.byteLength(row.value + row.ending) > start) {
						this.forget(row);
					} else {
						row.start += byteShift;
						row.line += lineShift;
						kept.set(row.line, row);
					}
				}
				const previous = kept.get(first.line + lineShift - 1)?.ending ?? first.previousEnding;
				const size = Buffer.byteLength(replacement);
				let cursor = start + byteShift, line = first.line + lineShift, previousEnding = previous;
				// Never issue a reference for a partial line, or let preview limits
				// turn a confirmed remote write into an apparent failure.
				for (const match of replacement.matchAll(/[^\n]*\n|[^\n]+$/g)) {
					const raw = match[0];
					budget -= Buffer.byteLength(raw) + 10;
					if (budget < 0 || preview.length >= 24 || this.issued >= ANCHOR_COUNT) {
						limited = true;
						break;
					}
					const ending = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
					const value = raw.slice(0, raw.length - ending.length);
					const row = { page, id: this.mint(), line: line++, start: cursor, value, ending, previousEnding };
					preview.push(row);
					hunk.rows.push(row);
					this.touch(row, page);
					kept.set(row.line, row);
					this.owners.set(row.id, { file, row });
					this.bytes += Buffer.byteLength(value);
					cursor += Buffer.byteLength(raw);
					previousEnding = ending;
				}
				hunk.after = hunk.line + (replacement.match(/\n/g)?.length ?? 0) + Number(!!replacement && !replacement.endsWith("\n"));
				const next = originals[index];
				if (next?.start === end) next.previousEnding = replacement ? (replacement.endsWith("\r\n") ? "\r\n" : "\n") : previous;
				byteShift += size - (end - start);
				lineShift += (replacement.match(/\n/g)?.length ?? 0) - (last.line - first.line + Number(!!last.ending)) - Number(start < first.start);
			}
			for (const row of originals.slice(index)) {
				row.start += byteShift;
				row.line += lineShift;
				kept.set(row.line, row);
			}
			file.hash = hash;
			file.rows = kept;
			this.trim();
			if (!kept.size) this.files.delete(key);
			const output: string[] = [];
			let extra = 4096;
			for (const h of hunks) {
				output.push("@@ Line " + h.line + " @@");
				const context = (n: number) => {
					const r = kept.get(n);
					if (!r || preview.includes(r)) return;
					const size = Buffer.byteLength(r.value) + 10;
					if (extra >= size) { output.push(" " + fmtRow(r.id, r.value)); extra -= size; }
				};
				context(h.line - 2); context(h.line - 1);
				const removed = h.old.replace(/\r?\n$/, "").replace(/\r?\n/g, "\n-");
				if (Buffer.byteLength(removed) <= extra) { output.push("-" + removed); extra -= Buffer.byteLength(removed); }
				else output.push("-[removed text omitted]");
				for (const row of h.rows) output.push("+" + fmtRow(row.id, row.value));
				context(h.after); context(h.after + 1);
			}
			if (limited) output.push("[Preview limited; re-read with anchors:true for more.]");
			return output.join("\n");
		};
		return { path: file.path, patch, offset: first.line, commit, inverse };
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
	const chunks: Buffer[] = [];
	let cursor = 0;
	for (const { start, end, replacement } of patch.spans) {
		if (start < cursor || end < start || end > bytes.length) throw new Error("Invalid anchor span");
		chunks.push(bytes.subarray(cursor, start), Buffer.from(replacement));
		cursor = end;
	}
	chunks.push(bytes.subarray(cursor));
	const updated = Buffer.concat(chunks);
	checkBytes(updated);
	if (bytes.equals(updated)) throw new Error("No changes");
	signal.throwIfAborted();
	await ops.writeFile(path, updated.toString("utf8"));
	return digest(updated);
}
