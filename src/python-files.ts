import {
	DEFAULT_MAX_BYTES,
	formatSize,
	truncateHead,
	type EditToolDetails,
	type ReadToolDetails,
	type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import type { ExactEdit } from "./file-tools.ts";

export interface PythonFileRequest {
	operation: "read" | "write" | "edit";
	displayPath?: string;
	path: string;
	offset?: number;
	limit?: number;
	fast?: boolean;
	anchors?: boolean;
	match?: string;
	context?: number;
	log?: unknown;
	createOnly?: boolean;
	feedback?: boolean;
	returnContext?: number;
	patch?: import("./anchors.ts").Patch;
	tail?: number;
	content?: string;
	edits?: ExactEdit[];
}

export interface PythonFileExecutor {
	runPythonFileOperation(request: PythonFileRequest, signal?: AbortSignal): Promise<unknown>;
}

interface PythonReadResult {
	partial?: boolean;
	content: string;
	totalFileLines: number;
	selectedLines: number;
	selectedBytes: number;
	firstLineBytes: number;
	lastLineEmpty: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid Python helper ${label} response`);
	}
	return value as Record<string, unknown>;
}

function numberField(value: Record<string, unknown>, key: string): number {
	const result = value[key];
	if (typeof result !== "number" || !Number.isFinite(result)) throw new Error(`Invalid Python helper number field: ${key}`);
	return result;
}

function stringField(value: Record<string, unknown>, key: string): string {
	const result = value[key];
	if (typeof result !== "string") throw new Error(`Invalid Python helper string field: ${key}`);
	return result;
}

export function supportsPythonReadRange(offset?: number, limit?: number): boolean {
	return (offset === undefined || Number.isInteger(offset))
		&& (limit === undefined || (Number.isInteger(limit) && limit >= 0));
}

function readResult(value: unknown): PythonReadResult {
	const result = record(value, "read");
	return {
		partial: result.partial === true,
		content: stringField(result, "content"),
		totalFileLines: numberField(result, "totalFileLines"),
		selectedLines: numberField(result, "selectedLines"),
		selectedBytes: numberField(result, "selectedBytes"),
		firstLineBytes: numberField(result, "firstLineBytes"),
		lastLineEmpty: result.lastLineEmpty === true,
	};
}

function oversizedFirstLineTruncation(): TruncationResult {
	return truncateHead("x".repeat(DEFAULT_MAX_BYTES + 1));
}

export function formatPythonRead(path: string, offset: number | undefined, limit: number | undefined, result: PythonReadResult) {
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const startLineDisplay = startLine + 1;
	if (startLine >= result.totalFileLines) {
		throw new Error(`Offset ${offset} is beyond end of file (${result.totalFileLines} lines total)`);
	}

	const baseTruncation = result.firstLineBytes > DEFAULT_MAX_BYTES
		? oversizedFirstLineTruncation()
		: truncateHead(result.content);
	const truncation: TruncationResult = {
		...baseTruncation,
		totalLines: result.selectedBytes === 0 ? 0 : result.selectedLines - (result.lastLineEmpty ? 1 : 0),
		totalBytes: result.selectedBytes,
	};
	const userLimitedLines = limit === undefined
		? undefined
		: Math.min(startLine + limit, result.totalFileLines) - startLine;
	const total = result.partial ? "" : ` of ${result.totalFileLines}`;
	let outputText: string;
	let details: ReadToolDetails | undefined;

	if (truncation.firstLineExceedsLimit) {
		outputText = `[Line ${startLineDisplay} is ${formatSize(result.firstLineBytes)}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
		details = { truncation };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		outputText = truncation.content;
		if (truncation.truncatedBy === "lines") {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay}${total}. Use offset=${nextOffset} to continue.]`;
		} else {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay}${total} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
		}
		details = { truncation };
	} else if (result.partial) {
		outputText = `${truncation.content}\n\n[More lines in file. Use offset=${startLineDisplay + result.selectedLines} to continue.]`;
	} else if (userLimitedLines !== undefined && startLine + userLimitedLines < result.totalFileLines) {
		const remaining = result.totalFileLines - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;
		outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
	} else {
		outputText = truncation.content;
	}

	return {
		content: [{ type: "text" as const, text: outputText }],
		details,
		structuredContent: outputText,
	};
}

export async function pythonReadFile(
	executor: PythonFileExecutor,
	path: string,
	offset: number | undefined,
	limit: number | undefined,
	signal?: AbortSignal,
	fast?: boolean,
	tail?: number,
) {
	throwIfAborted(signal);
	const response = await executor.runPythonFileOperation({ operation: "read", path, offset, limit, ...(fast !== undefined ? { fast } : {}), ...(tail ? { tail } : {}) }, signal);
	throwIfAborted(signal);
	const result = formatPythonRead(path, offset, limit, readResult(response));
	if (tail && result.details?.truncation?.truncated) {
		const text = "[Tail exceeds output budget. Request fewer lines with tail, or use remote_bash tail -c.]";
		return { ...result, content: [{ type: "text" as const, text }], structuredContent: text };
	}
	return result;
}

export async function pythonWriteFile(
	executor: PythonFileExecutor,
	path: string,
	content: string,
	signal?: AbortSignal,
	displayPath = path,
	createOnly = false,
) {
	throwIfAborted(signal);
	await executor.runPythonFileOperation({ operation: "write", path, content, ...(createOnly ? { createOnly } : {}) }, signal);
	return { content: [{ type: "text" as const, text: `Successfully wrote to ${displayPath}` }], details: undefined };
}

export async function pythonEditFile(
	executor: PythonFileExecutor,
	path: string,
	edits: ExactEdit[],
	signal?: AbortSignal,
	displayPath = path,
	feedback?: (result: Record<string, unknown>) => void,
	returnContext?: number,
) {
	if (edits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	throwIfAborted(signal);
	const response = record(await executor.runPythonFileOperation({ operation: "edit", path, displayPath, edits, ...(feedback ? { feedback:true, returnContext } : {}) }, signal), "edit");
	feedback?.(response);
	const details = record(response.details, "edit details") as unknown as EditToolDetails;
	return {
		content: [{ type: "text" as const, text: `Successfully replaced ${edits.length} block(s) in ${displayPath}.` }],
		details,
	};
}

