import {
	createBashTool,
	createReadTool,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { SessionState } from "./session.ts";
import { guideFailure } from "./errors.ts";
import { headTail } from "./output.ts";
import { applyPatch, readAnchors, type Change } from "./anchors.ts";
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

export function registerRemoteTools(pi: ExtensionAPI, manager: HostManager, state = new SessionState()) {
	const anchors = state.anchors;
	const register: ExtensionAPI["registerTool"] = definition => {
		const execute = definition.execute;
		pi.registerTool({ ...definition, async execute(...args) {
			try { return await execute(...args); }
			catch (error) { throw guideFailure(error); }
		} });
	};
	const hostSchema = Type.Unsafe<string>({ type: "string", enum: manager.config.hosts, description: "SSH alias" });
	const timeoutSchema = Type.Optional(Type.Integer({ minimum: 1, maximum: 86400, description: "Total seconds; files: 120" }));
	const cwdSchema = Type.Optional(Type.String({ description: "Default: ~" }));
	const bashOutputSchema = createBashTool(process.cwd()).outputSchema;
	const readOutputSchema = createReadTool(process.cwd()).outputSchema;

	register(defineTool({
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
			return textResult(hosts.map(h => h.connected ? [h.host,"connected",h.platform,h.fileMode].join(" ") : h.host + " disconnected").join("\n"), { hosts });
		},
	}));

	register(defineTool({
		...header("bash"), name: "remote_bash",
		label: "Remote Bash",
		description: "Run noninteractive remote Bash.",
		promptSnippet: "Execute Bash commands on a configured remote SSH host",
		promptGuidelines: ["Use remote_bash for commands on a configured remote host; host is required and cwd defaults to ~."],
		parameters: Type.Object({
			host: hostSchema,
			command: Type.String(),
			output: Type.Optional(Type.Literal("both", { description: "Keep head + tail" })),
			cwd: cwdSchema,
			timeout: timeoutSchema,
		}),
		outputSchema: bashOutputSchema,
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, command, cwd, timeout, output }, signal, onUpdate) {
			return commandDeadline(timeout, signal, active => manager.use(host, active, async connection => {
				const remoteCwd = resolveRemotePath(connection.facts.home, cwd ?? "~");
				const tool = createBashTool(remoteCwd, {
					operations: output ? headTail(connection.bashOperations()) : connection.bashOperations(),
					exposeSessionEnvironment: false,
				});
				return tool.execute(id, { command }, active, onUpdate);
			}));
		},
	}));

	register(defineTool({
		...header("read"), name: "remote_read",
		label: "Remote Read",
		description: "Read text/image. match: literal search. String offset: served anchor. cursor: appended logs.",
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
			offset: Type.Optional(Type.Union([Type.Integer({minimum:1,maximum:2147483647}), Type.String({pattern:"^[a-z]{5}$"})])),
			match: Type.Optional(Type.String({minLength:1})),
			context: Type.Optional(Type.Integer({minimum:0,maximum:10})),
			cursor: Type.Optional(Type.Literal("previous")),
			ifUnchanged: Type.Optional(Type.Literal("summary")),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
		}),
		outputSchema: readOutputSchema,
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, offset, limit, timeout, fast, anchors: anchored, tail, match, context, cursor, ifUnchanged }, signal, onUpdate, ctx) {
			const session = ctx?.sessionManager.getSessionId() ?? "";
			const query = {offset, limit, anchors:anchored, match, context, cursor, tail, ifUnchanged};
			if (typeof offset !== "string") validateNumber("offset", offset);
			if (context !== undefined && match === undefined) throw new Error("context requires match");
			if (cursor && (offset || limit || fast || anchored || match || ifUnchanged)) throw new Error("Use cursor alone, optionally with initial tail");
			if ((match !== undefined || typeof offset === "string") && (tail || fast || (match !== undefined && typeof offset === "string"))) throw new Error("Search or anchor offset excludes tail/fast");
			validateNumber("limit", limit);
			validateNumber("tail", tail);
			if (tail && (tail > 2000 || offset || limit || fast || anchored)) throw new Error("tail accepts 1–2000 lines and cannot be combined with other read modes");
			if (anchored && fast) throw new Error("anchors requires a full revision hash; omit fast");
			return fileDeadline(host, "read", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					const image = detectImageMimeType(absolutePath);
					state.bind(host,connection);
					const show = (raw:string) => {
						const output = state.summarize(host,session,absolutePath,query,raw);
						return { content: [{ type: "text" as const, text: output }], structuredContent: output, details: undefined };
					};
					if (cursor || anchored || match !== undefined || typeof offset === "string") {
						if (image) throw new Error("This mode requires text");
						const raw = await state.special(connection,session,host,absolutePath,query,signal);
						return show(raw);
					}
					const python = connection.facts.fileMode === "python" && !image && supportsPythonReadRange(offset, limit);
					if (!python && (fast || tail)) throw new Error("fast and tail require Python text mode");
					const result = python ? await pythonReadFile(connection, absolutePath, offset, limit, signal, fast, tail) :
						await createReadTool("/", {operations:remoteReadOperations(connection.readOperations())}).execute(id,{path:absolutePath,offset,limit},signal,onUpdate);
					if (!image && result.content[0]?.type === "text") {
						const shown = show(result.content[0].text);
						if (ifUnchanged && shown.structuredContent !== result.content[0].text) return shown;
					}
					return result;
				}));
		},
	}));

	register(defineTool({
		...header("write"), name: "remote_write",
		label: "Remote Write",
		description: "Create or overwrite a remote file, including parents.",
		promptSnippet: "Create or overwrite files on a configured remote SSH host",
		promptGuidelines: ["Use remote_write only for new remote files or complete rewrites; use remote_edit for targeted changes."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String(),
			content: Type.String(),
			createOnly: Type.Optional(Type.Boolean()),
			cwd: cwdSchema,
			timeout: timeoutSchema,
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, content, cwd, timeout, createOnly }, signal, onUpdate) {
			return fileDeadline(host, "write", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					return connection.mutate(absolutePath, "write", signal, async () => {
						signal.throwIfAborted();
						if (connection.facts.fileMode === "python") {
							return pythonWriteFile(connection, absolutePath, content, signal, path, createOnly);
						}
						return writeRemoteFile(connection.facts.home, cwd ?? "~", path, content, connection.writeOperations(signal, createOnly), signal, host);
					});
				}));
		},
	}));

	register(defineTool({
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
			returnContext: Type.Optional(Type.Integer({ minimum:0, maximum:10, description:"Return fresh anchors" })),
			edits: Type.Array(Type.Object({
				oldText: Type.String(),
				newText: Type.String({ description: "Replacement text" }),
			}), {
				minItems: 1,
			}),
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, edits, timeout, returnContext }, signal, onUpdate, ctx) {
			const session = ctx?.sessionManager.getSessionId() ?? "";
			return fileDeadline(host, "edit", timeout, signal, (signal) =>
				manager.use(host, signal, async connection => {
					const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
					return connection.mutate(absolutePath, "edit", signal, async () => {
						signal.throwIfAborted();
						state.bind(host, connection);
						let preview = "";
						const remember = (feedback: Parameters<SessionState["exact"]>[3]) => {
							try { preview = state.exact(session,host,absolutePath,feedback); }
							catch { preview = "[Preview unavailable; re-read with anchors:true]"; }
						};
						const apply = async () => connection.facts.fileMode === "python" ?
							await pythonEditFile(connection,absolutePath,edits,signal,path,remember,returnContext) :
							await editRemoteFile(connection.facts.home,cwd ?? "~",path,edits,connection.editOperations(signal),signal,host,(old,updated,line) => {
								try { remember(state.localFeedback(old,updated,line,returnContext)); } catch { remember({}); }
							});
						const result = await apply().catch(async error => {
							if (returnContext !== undefined && error instanceof Error && /Could not find edits|not unique/.test(error.message)) {
								const index = Number(error.message.match(/edits\[(\d+)\]/)?.[1] ?? 0);
								const match = edits[index]?.oldText.trim().split(/\r?\n/)[0]?.trim();
								if (match) {
									const hints = await state.special(connection,session,host,absolutePath,{ match,context:returnContext,anchors:true,limit:3 },signal).catch(()=>undefined);
									if (hints) error.message += "\nCandidates (not applied):\n" + hints;
								}
							}
							throw error;
						});
						if (preview) result.content[0].text += "\n" + preview;
						return result;
					});
				}));
		},
	}));

	async function changeRows(host: string, timeout: number | undefined, change: Change | Change[], session: string, parent?: AbortSignal) {
		return fileDeadline(host, "edit", timeout, parent, async signal => {
			return manager.use(host, signal, async connection => {
				state.bind(host,connection);
				const { path, patch, offset, commit, inverse } = await anchors.plan(session,host,change,signal);
				return connection.mutate(path, "edit", signal, async () => {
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
					state.record(host,session,path,inverse(hash));
					const preview = commit(hash);
					return textResult("Updated " + path + (preview ? "\n" + preview : ". Re-read with anchors:true."), { path });
				});
			});
		});
	}
	const ref = Type.String({ pattern: "^[a-z]{5}$" });
	const range = Type.Object({ remove_from: ref, remove_to: ref, text: Type.String() });
	register(defineTool({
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
	return () => state.clear();
}
