import {
	createBashTool,
	createReadTool,
	defineTool,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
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
		"remote_bash, remote_read, remote_write, and remote_edit require host. remote_hosts requires host only when action=diagnose. host must exactly match an entry in the configured hosts[] SSH alias allowlist. cwd defaults to the remote user's home directory.",
};

function textResult(text: string, details: unknown) {
	return { content: [{ type: "text" as const, text }], details };
}

export function registerRemoteTools(pi: ExtensionAPI, manager: HostManager): void {
	const hostSchema = Type.Unsafe<string>({ type: "string", enum: manager.config.hosts, description: "SSH alias from the configured hosts[] allowlist" });
	const cwdSchema = Type.Optional(Type.String({ description: "Remote working directory; defaults to ~" }));
	const bashOutputSchema = createBashTool(process.cwd()).outputSchema;
	const readOutputSchema = createReadTool(process.cwd()).outputSchema;

	pi.registerTool(defineTool({
		name: "remote_hosts",
		label: "Remote Hosts",
		description: "List hosts, show cached status, or return a per-stage SSH/SFTP/Bash diagnostic report even when a connection fails",
		promptSnippet: "List or check SSH hosts available to remote_* tools",
		promptGuidelines: ["Use remote_hosts to discover valid host values before a remote_* call when the user has not named a configured host."],
		parameters: Type.Object({
			action: Type.Unsafe<"list" | "status" | "diagnose">({
				type: "string",
				enum: ["list", "status", "diagnose"],
				description: "list shows aliases; status shows cached state; diagnose opens a connection and requires host",
			}),
			host: Type.Optional(hostSchema),
		}),
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(_id, { action, host }) {
			if (action === "diagnose") {
				if (!host) throw new Error("host is required when action=diagnose");
				const diagnostics = new ConnectionDiagnosticLog();
				try {
					const connection = await manager.get(host, diagnostics.observe);
					const details = {
						ok: true,
						...connection.facts,
						checks: diagnostics.checks(host, true),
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
		name: "remote_bash",
		label: "Remote Bash",
		description: "Execute a non-interactive Bash command on an allowlisted SSH host. cwd defaults to the remote home; output and truncation follow Pi's native bash tool",
		promptSnippet: "Execute Bash commands on a configured remote SSH host",
		promptGuidelines: ["Use remote_bash for commands on a configured remote host; host is required and cwd defaults to ~."],
		parameters: Type.Object({
			host: hostSchema,
			command: Type.String({ description: "Bash command to execute remotely" }),
			cwd: cwdSchema,
			timeout: Type.Optional(Type.Number({ description: "Timeout in seconds" })),
		}),
		outputSchema: bashOutputSchema,
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, command, cwd, timeout }, signal, onUpdate) {
			const connection = await manager.get(host);
			const remoteCwd = resolveRemotePath(connection.facts.home, cwd ?? "~");
			const tool = createBashTool(remoteCwd, {
				operations: connection.bashOperations(),
				exposeSessionEnvironment: false,
			});
			return tool.execute(id, { command, timeout }, signal, onUpdate);
		},
	}));

	pi.registerTool(defineTool({
		name: "remote_read",
		label: "Remote Read",
		description: "Read a text file or image from an allowlisted SSH host. Relative paths resolve against cwd or the remote home; pagination and truncation follow Pi's native read tool",
		promptSnippet: "Read files on a configured remote SSH host",
		promptGuidelines: ["Use remote_read instead of remote_bash cat for remote file reads; host is required and relative paths start at cwd or ~."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String({ description: "Remote absolute path, ~/path, or path relative to cwd" }),
			cwd: cwdSchema,
			offset: Type.Optional(Type.Number({ description: "1-based starting line" })),
			limit: Type.Optional(Type.Number({ description: "Maximum lines to read" })),
		}),
		outputSchema: readOutputSchema,
		namespace,
		annotations: { readOnlyHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, offset, limit }, signal, onUpdate) {
			const connection = await manager.get(host);
			const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
			if (connection.facts.fileMode === "python" && !detectImageMimeType(absolutePath) && supportsPythonReadRange(offset, limit)) {
				return pythonReadFile(connection, absolutePath, offset, limit, signal);
			}
			const tool = createReadTool("/", { operations: remoteReadOperations(connection.readOperations()) });
			return tool.execute(id, { path: absolutePath, offset, limit }, signal, onUpdate);
		},
	}));

	pi.registerTool(defineTool({
		name: "remote_write",
		label: "Remote Write",
		description: "Create or completely overwrite a file on an allowlisted SSH host. Parent directories are created automatically; writes use a Python fast path when available and SFTP otherwise",
		promptSnippet: "Create or overwrite files on a configured remote SSH host",
		promptGuidelines: ["Use remote_write only for new remote files or complete rewrites; use remote_edit for targeted changes."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String({ description: "Remote absolute path, ~/path, or path relative to cwd" }),
			content: Type.String(),
			cwd: cwdSchema,
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, content, cwd }, signal, onUpdate) {
			const connection = await manager.get(host);
			const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
			if (connection.facts.fileMode === "python") {
				return pythonWriteFile(connection, absolutePath, content, signal, path);
			}
			return writeRemoteFile(connection.facts.home, cwd ?? "~", path, content, connection.writeOperations(), signal, host);
		},
	}));

	pi.registerTool(defineTool({
		name: "remote_edit",
		label: "Remote Edit",
		description: "Apply exact, uniquely matched, non-overlapping replacements to one file on an allowlisted SSH host. All edits target the same original content; validation failure writes nothing",
		promptSnippet: "Make exact-text edits on a configured remote SSH host",
		promptGuidelines: ["Use remote_edit for targeted remote changes. Every edits[].oldText must exactly and uniquely match the remote file."],
		parameters: Type.Object({
			host: hostSchema,
			path: Type.String({ description: "Remote absolute path, ~/path, or path relative to cwd" }),
			cwd: cwdSchema,
			edits: Type.Array(Type.Object({
				oldText: Type.String({ description: "Exact text to replace; it must occur exactly once in the original file" }),
				newText: Type.String({ description: "Replacement text" }),
			}), {
				minItems: 1,
				description: "One or more unique, non-overlapping replacements matched against the same original file",
			}),
		}),
		namespace,
		annotations: { destructiveHint: true, openWorldHint: true },
		async execute(id, { host, path, cwd, edits }, signal, onUpdate) {
			const connection = await manager.get(host);
			const absolutePath = resolveRemotePath(connection.facts.home, path, cwd ?? "~");
			if (connection.facts.fileMode === "python") {
				return pythonEditFile(connection, absolutePath, edits, signal, path);
			}
			return editRemoteFile(connection.facts.home, cwd ?? "~", path, edits, connection.editOperations(), signal, host);
		},
	}));
}
