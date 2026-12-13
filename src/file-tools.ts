import { posix } from "node:path";
import { createTwoFilesPatch, FILE_HEADERS_ONLY, structuredPatch } from "diff";
import type { EditOperations, EditToolDetails, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { resolveRemotePath } from "./remote-path.ts";
import { isUtf8 } from "node:buffer";
import { MAX_EDIT_BYTES } from "./sftp.ts";
import { RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";

export interface ExactEdit {
	oldText: string;
	newText: string;
}

interface Replacement {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function applyReplacements(content: string, replacements: Replacement[]): string {
	let result = content;
	for (const replacement of [...replacements].sort((a, b) => b.matchIndex - a.matchIndex)) {
		result = result.slice(0, replacement.matchIndex) + replacement.newText + result.slice(replacement.matchIndex + replacement.matchLength);
	}
	return result;
}

/** All edits match the same original content; overlapping or ambiguous edits fail before anything is written. */
export function applyExactEdits(content: string, edits: ExactEdit[], path: string) {
	const normalized = edits.map((edit) => ({ oldText: normalizeToLF(edit.oldText), newText: normalizeToLF(edit.newText) }));
	const replacements: Replacement[] = [];
	for (let editIndex = 0; editIndex < normalized.length; editIndex++) {
		const edit = normalized[editIndex];
		if (!edit.oldText) throw new Error(`edits[${editIndex}].oldText must not be empty in ${path}`);
		const matchIndex = content.indexOf(edit.oldText);
		if (matchIndex < 0) throw new Error(`Could not find edits[${editIndex}].oldText in ${path}. Match the original file exactly.`);
		const second = content.indexOf(edit.oldText, matchIndex + 1);
		if (second >= 0) throw new Error(`edits[${editIndex}].oldText is not unique in ${path}; found at least two matches.`);
		replacements.push({ editIndex, matchIndex, matchLength: edit.oldText.length, newText: edit.newText });
	}
	replacements.sort((a, b) => a.matchIndex - b.matchIndex);
	for (let i = 1; i < replacements.length; i++) {
		const previous = replacements[i - 1];
		const current = replacements[i];
		if (previous.matchIndex + previous.matchLength > current.matchIndex) {
			throw new Error(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit.`);
		}
	}
	const newContent = applyReplacements(content, replacements);
	if (newContent === content) throw new Error(`No changes would be made to ${path}.`);
	return { baseContent: content, newContent, replacements };
}

// Adapted from Pi's edit-diff.ts: map LF-normalized offsets back to CRLF content.
function lineEndingAt(content: string, offset: number): string {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

export function applyReplacementsToOriginal(originalContent: string, replacements: Replacement[]): string {
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number) => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};
	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string) => {
		if (!part) return;
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = lineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

function lineCount(text: string): number {
	let count = 1;
	for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) count++;
	return count;
}

export function generateEditDetails(path: string, oldContent: string, newContent: string): EditToolDetails {
	const patch = createTwoFilesPatch(path, path, oldContent, newContent, undefined, undefined, {
		context: 4,
		headerOptions: FILE_HEADERS_ONLY,
	});
	const structured = structuredPatch(path, path, oldContent, newContent, undefined, undefined, { context: 4 });
	const width = String(Math.max(lineCount(oldContent), lineCount(newContent))).length;
	const output: string[] = [];
	let firstChangedLine: number | undefined;
	for (let hunkIndex = 0; hunkIndex < structured.hunks.length; hunkIndex++) {
		const hunk = structured.hunks[hunkIndex];
		if (hunkIndex > 0) output.push(` ${"".padStart(width)} ...`);
		let oldLine = Math.max(1, hunk.oldStart);
		let newLine = Math.max(1, hunk.newStart);
		for (const line of hunk.lines) {
			const marker = line[0];
			const text = line.slice(1);
			if (marker === "+" || marker === "-") firstChangedLine ??= newLine;
			if (marker === "+") {
				output.push(`+${String(newLine).padStart(width)} ${text}`);
				newLine++;
			} else if (marker === "-") {
				output.push(`-${String(oldLine).padStart(width)} ${text}`);
				oldLine++;
			} else if (marker === " ") {
				output.push(` ${String(oldLine).padStart(width)} ${text}`);
				oldLine++;
				newLine++;
			}
		}
	}
	return { diff: output.join("\n"), patch, firstChangedLine };
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

export async function writeRemoteFile(
	home: string,
	cwd: string | undefined,
	inputPath: string,
	content: string,
	operations: WriteOperations,
	signal?: AbortSignal,
	alias?: string,
) {
	const path = resolveRemotePath(home, inputPath, cwd);
	throwIfAborted(signal);
	await operations.mkdir(posix.dirname(path));
	throwIfAborted(signal);
	try {
		await operations.writeFile(path, content);
	} catch (error) {
		if (signal?.aborted) throw unknownRemoteFileOutcome(alias, "write", error);
		throw error;
	}
	return { content: [{ type: "text" as const, text: `Successfully wrote to ${inputPath}` }], details: undefined };
}

export async function editRemoteFile(
	home: string,
	cwd: string | undefined,
	inputPath: string,
	edits: ExactEdit[],
	operations: EditOperations,
	signal?: AbortSignal,
	alias?: string,
	feedback?: (old: Buffer, updated: Buffer, line: number) => void,
) {
	if (edits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	const path = resolveRemotePath(home, inputPath, cwd);
	throwIfAborted(signal);
	try {
		await operations.access(path);
	} catch (error) {
		throwIfAborted(signal);
		const code = error instanceof Error && "code" in error ? `Error code: ${error.code}` : String(error);
		throw new Error(`Could not edit file: ${inputPath}. ${code}.`, { cause: error });
	}
	throwIfAborted(signal);
	const bytes = await operations.readFile(path);
	if (bytes.length > MAX_EDIT_BYTES) throw new RemoteCallError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB");
	if (!isUtf8(bytes)) throw new RemoteCallError("E_REMOTE_ENCODING", "Cannot edit non-UTF-8 file: " + path);
	const raw = bytes.toString("utf8");
	throwIfAborted(signal);
	const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
	const original = bom ? raw.slice(1) : raw;
	const { baseContent, newContent, replacements } = applyExactEdits(normalizeToLF(original), edits, inputPath);
	const details = generateEditDetails(inputPath, baseContent, newContent);
	throwIfAborted(signal);
	const finalContent = bom + (original === baseContent ? newContent : applyReplacementsToOriginal(original, replacements));
	try {
		await operations.writeFile(path, finalContent);
	} catch (error) {
		if (signal?.aborted) throw unknownRemoteFileOutcome(alias, "edit", error);
		throw error;
	}
	feedback?.(bytes, Buffer.from(finalContent), details.firstChangedLine ?? 1);
	return {
		content: [{ type: "text" as const, text: `Successfully replaced ${edits.length} block(s) in ${inputPath}.` }],
		details,
	};
}

/** Pi resolves tool paths with the local OS first. Convert its absolute Windows path back to remote POSIX. */
export function nativeToolPathToRemote(path: string): string {
	if (process.platform !== "win32") return path;
	return path.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
}

export function remoteReadOperations(operations: ReadOperations): ReadOperations {
	const createReadStream = operations.createReadStream;
	const detectImageMimeType = operations.detectImageMimeType;
	return {
		readFile: (path) => operations.readFile(nativeToolPathToRemote(path)),
		access: (path) => operations.access(nativeToolPathToRemote(path)),
		detectImageMimeType: async (path) => (await detectImageMimeType?.(nativeToolPathToRemote(path))) ?? null,
		createReadStream: (path, options) => {
			if (!createReadStream) throw new Error("This remote read transport does not support streaming");
			return createReadStream(nativeToolPathToRemote(path), options);
		},
	};
}
