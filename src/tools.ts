import {
	createBashTool,
	createReadTool,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { AnchorStore, applyPatch, readAnchors, type Change } from "./anchors.ts";
import { header } from "./render.ts";
import { commandDeadline, fileDeadline, validateNumber } from "./deadline.ts";
import { Type } from "typebox";
import { editRemoteFile, remoteReadOperations, writeRemoteFile } from "./file-tools.ts";
import type { HostManager } from "./host-manager.ts";
import { pythonEditFile, pythonReadFile, pythonWriteFile, supportsPythonReadRange } from "./python-files.ts";
import { detectImageMimeType } from "./sftp.ts";
import { resolveRemotePath } from "./remote-path.ts";
import { ConnectionDiagnosticLog, connectionDiagnosticError } from "./diagnostics.ts";

const namespace = {
	name: "remote-call",
	aliases: ["remote_call"],
	description: "Shell and file tools on configured SSH hosts; no remote Pi or agent is installed.",
	instructions:
		"All tools except remote_hosts require host. Use remote_read with anchors:true before remote_replace. remote_hosts requires host only when action=diagnose. host must exactly match an entry in the configured hosts[] SSH alias allowlist. cwd defaults to the remote user's home directory.",
};

function textResult(text: string, details: unknown) {
	return { content: [{ type: "text" as const, text }], details };
}

export function registerRemoteTools(pi: ExtensionAPI, manager: HostManager) {
	const anchors = new AnchorStore();
	const hostSchema = Type.Unsafe<string>({ type: "string", enum: manager.config.hosts, description: "SSH alias" });
	const timeoutSchema = Type.Optional(Type.Integer({ minimum: 1, maximum: 86400, description: "Total seconds; files: 120" }));
	const cwdSchema = Type.Optional(Type.String({ description: "Default: ~" }));
	const bashOutputSchema = createBashTool(process.cwd()).outputSchema;
	const readOutputSchema = createReadTool(process.cwd()).outputSchema;

	pi.registerTool(defineTool({
		...header("hosts"), name: "remote_hosts",
		label: "Remote Hosts",
		description: "List SSH hosts, cached status or live diagnostics.",
		promptSnippet: "List or check SSH hosts available to remote_* tools",
		promptGuidelines: ["Use remote_hosts to discover valid host values before a remote_* call when the user has not named a configured host."],
		parameters: Type.Object({
			action: Type.Unsafe<"list" | "status" | "diagnose">({
				type: "string",
				enum: ["list", "status", "diagnose"],
				description: "diagnose requires host",
			}),
			host: Type.Optional(hostSchema),
		}),
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_id, { action, host }, signal) {
			if (action === "diagnose") {
				if (!host) throw new Error("host is required when action=diagnose");
				const diagnostics = new ConnectionDiagnosticLog();
				try {
					const facts = await manager.diagnose(host, diagnostics.observe, signal);
					const details = {
						ok: true,
						...facts,
						checks: diagnostics.checks(host),
						stages: diagnostics.stages,
					};
					return textResult(JSON.stringify(details, null, 2), details);
				} catch (error) {
					diagnostics.fail(host, error);
					const details = {
						ok: false,
						host,
						checks: diagnostics.checks(host),
						stages: diagnostics.stages,
						error: connectionDiagnosticError(error),
					};
					return textResult(JSON.stringify(details, null, 2), details);
				}
			}
			if (action === "status" && host) {
				const status = manager.list().find((entry) => entry.host === host)!;
				return textResult(JSON.stringify(status, null, 2), status);
			}
			const hosts = manager.list();
			return textResult(JSON.stringify(hosts, null, 2), { hosts });
		},
	}));

	pi.registerTool(defineTool({
		...header("bash"), name: "remote_bash",
		label: "Remote Bash",
		description: "Run noninteractive remote Bash.",
		promptSnippet: "Execute Bash commands on a configured remote SSH host",
		promptGuidelines: ["Use remote_bash for commands on a configured remote host; host is required and cwd defaults to ~."],
		parameters: Type.Object({
			host: hostSchema,
			command: Type.String(),
			cwd: cwdSchema,
			timeout: timeoutSchema,
		}),
		outputSchema: bashOutputSchema,
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, command, cwd, timeout }, signal, onUpdate) {
			return commandDeadline(timeout, signal, active => manager.use(host, active, async connection => {
				const remoteCwd = resolveRemotePath(connection.facts.home, cwd ?? "~");
				const tool = createBashTool(remoteCwd, {
					operations: connection.bashOperations(),
					exposeSessionEnvironment: false,
				});
				return tool.execute(id, { command }, active, onUpdate);
			}));
		},
	}));

	pi.registerTool(defineTool({
		...header("read"), name: "remote_read",
		label: "Remote Read",
		description: "Read remote text or image. tail excludes all other read modes.",
		promptSnippet: "Read files on a configured remote SSH host",
		promptGuidelines: ["Use remote_read instead of remote_bash cat for remote file reads; host is required and relative paths start at cwd or ~."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String(),
			cwd: cwdSchema,
			timeout: timeoutSchema,
			anchors: Type.Optional(Type.Boolean({ description: "For remote_replace; ≤8 MiB" })),
			tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Last N lines (Python)" })),
			fast: Type.Optional(Type.Boolean({ description: "Python paging; false counts lines" })),
			offset: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647, description: "First line (1-based)" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
		}),
		outputSchema: readOutputSchema,
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, offset, limit, timeout, fast, anchors: anchored, tail }, signal, onUpdate, ctx) {
			validateNumber("offset", offset);
			validateNumber("limit", limit);
			validateNumber("tail", tail);
			if (tail && (tail > 2000 || offset || limit || fast || anchored)) throw new Error("tail accepts 1–2000 lines and cannot be combined with other read modes");
			if (anchored && fast) throw new Error("anchors requires a full revision hash; omit fast");
			return fileDeadline(host, "read", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					if (anchored) {
						if (detectImageMimeType(absolutePath)) throw new Error("Anchors require text");
						const page = await readAnchors(connection, absolutePath, offset ?? 1, Math.min(limit ?? 2000, 2000), signal);
						signal.throwIfAborted();
						const output = anchors.serve(ctx?.sessionManager.getSessionId() ?? "", host, absolutePath, offset ?? 1, page);
						return { content: [{ type: "text" as const, text: output }], structuredContent: output, details: undefined };
					}
					if (connection.facts.fileMode === "python" && !detectImageMimeType(absolutePath) && supportsPythonReadRange(offset, limit)) {
						return pythonReadFile(connection, absolutePath, offset, limit, signal, fast, tail);
					}
					if (fast || tail) throw new Error("fast and tail require Python text mode");
					const tool = createReadTool("/", { operations: remoteReadOperations(connection.readOperations()) });
					return tool.execute(id, { path: absolutePath, offset, limit }, signal, onUpdate);
				}));
		},
	}));

	pi.registerTool(defineTool({
		...header("write"), name: "remote_write",
		label: "Remote Write",
		description: "Create or overwrite a remote file, including parents.",
		promptSnippet: "Create or overwrite files on a configured remote SSH host",
		promptGuidelines: ["Use remote_write only for new remote files or complete rewrites; use remote_edit for targeted changes."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String(),
			content: Type.String(),
			cwd: cwdSchema,
			timeout: timeoutSchema,
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, content, cwd, timeout }, signal, onUpdate) {
			return fileDeadline(host, "write", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					return connection.mutate(absolutePath, "write", signal, async () => {
						signal.throwIfAborted();
						if (connection.facts.fileMode === "python") {
							return pythonWriteFile(connection, absolutePath, content, signal, path);
						}
						return writeRemoteFile(connection.facts.home, cwd ?? "~", path, content, connection.writeOperations(signal), signal, host);
					});
				}));
		},
	}));

	pi.registerTool(defineTool({
		...header("edit"), name: "remote_edit",
		label: "Remote Edit",
		description: "Replace unique, disjoint exact matches in one remote file, all or none.",
		promptSnippet: "Make exact-text edits on a configured remote SSH host",
		promptGuidelines: ["Use remote_edit for targeted remote changes. Every edits[].oldText must exactly and uniquely match the remote file."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String(),
			cwd: cwdSchema,
			timeout: timeoutSchema,
			edits: Type.Array(Type.Object({
				oldText: Type.String(),
				newText: Type.String({ description: "Replacement text" }),
			}), {
				minItems: 1,
			}),
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, edits, timeout }, signal, onUpdate) {
			return fileDeadline(host, "edit", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					return connection.mutate(absolutePath, "edit", signal, async () => {
						signal.throwIfAborted();
						if (connection.facts.fileMode === "python") {
							return pythonEditFile(connection, absolutePath, edits, signal, path);
						}
						return editRemoteFile(connection.facts.home, cwd ?? "~", path, edits, connection.editOperations(signal), signal, host);
					});
				}));
		},
	}));

	async function changeRows(host: string, timeout: number | undefined, change: Change | Change[], session: string, parent?: AbortSignal) {
		return fileDeadline(host, "edit", timeout, parent, async signal => {
			const { path, patch, offset, commit } = await anchors.plan(session, host, change, signal);
			return manager.use(host, signal, connection => connection.mutate(path, "edit", signal, async () => {
				let hash: string;
				try {
					hash = await applyPatch(connection, path, patch, signal);
				} catch (error) {
					if (error instanceof Error && error.message.includes("[E_STALE_ANCHOR]")) {
						let line = offset;
						let page = await readAnchors(connection, path, line, 10, signal).catch(() => undefined);
						if (!page && line > 1 && !signal.aborted) {
							line = 1;
							page = await readAnchors(connection, path, line, 10, signal).catch(() => undefined);
						}
						if (page) error.message += "\n" + anchors.serve(session, host, path, line, page);
					}
					throw error;
				}
				const preview = commit(hash);
				return textResult("Updated " + path + (preview ? "\n" + preview : ". Re-read with anchors:true."), { path });
			}));
		});
	}
	const ref = Type.String({ pattern: "^[a-z]{5}$" });
	const range = Type.Object({ remove_from: ref, remove_to: ref, text: Type.String() });
	pi.registerTool(defineTool({
		...header("replace"), name: "remote_replace", label: "Remote Replace", namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		description: "Replace one inclusive anchor range OR edits[] (same file, disjoint, atomic). Empty text deletes.",
		parameters: Type.Object({
			host: hostSchema, timeout: timeoutSchema,
			remove_from: Type.Optional(ref), remove_to: Type.Optional(ref), text: Type.Optional(Type.String()),
			edits: Type.Optional(Type.Array(range, { minItems: 1, maxItems: 64 })),
		}),
		async execute(_id, { host, timeout, edits, remove_from, remove_to, text }, signal, _update, ctx) {
			const session = ctx?.sessionManager.getSessionId() ?? "";
			if (edits && remove_from === undefined && remove_to === undefined && text === undefined) {
				return changeRows(host, timeout, edits, session, signal);
			}
			if (edits || !remove_from || !remove_to || typeof text !== "string") throw new Error("Use remove_from, remove_to and text OR edits[]");
			return changeRows(host, timeout, { remove_from, remove_to, text }, session, signal);
		},
	}));
	return () => anchors.clear();
}
