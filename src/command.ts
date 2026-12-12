import type { SshConnection } from "./transport.ts";
import { randomBytes } from "node:crypto";
import { asRemoteCallError, RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { ExitMarkerFilter } from "./exit-marker.ts";
import { remoteCommandScript, shellQuote } from "./remote-path.ts";
import type { Client, ClientChannel } from "ssh2";

export function watchdogScript(command: string, cwd: string, completionMarker?: string): string {
	return `set -m
${remoteCommandScript(`bash -c ${shellQuote(command)} </dev/null &`, cwd)}
command_pid=$!
(
  while IFS= read -r _; do :; done
  kill -TERM -- "-$command_pid" 2>/dev/null
  sleep 2
  kill -KILL -- "-$command_pid" 2>/dev/null
) &
watchdog_pid=$!
set +m
wait "$command_pid"
status=$?
disown %2 2>/dev/null
kill "$watchdog_pid" 2>/dev/null
${completionMarker ? `printf '\\n%s:%s\\n' ${shellQuote(completionMarker)} "$status" >&2\n` : ""}exit "$status"
`;
}

export async function openChannel(client: Client, command: string): Promise<ClientChannel> {
	return new Promise((resolve, reject) => client.exec(command, (error, channel) => (error ? reject(error) : resolve(channel))));
}

export async function executeRemote(
	connection: SshConnection,
	command: string,
	cwd: string,
	options: { onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; allowMissingExitStatus?: boolean; fileOperation?: "read" | "write" | "edit" },
): Promise<{ exitCode: number | null; missingExitStatus: boolean }> {
	if (!connection.isOpen) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${connection.facts.alias}`);
	if (options.signal?.aborted) throw new Error("Operation aborted");
	const completionMarker = `pi-remote-call-exit-${randomBytes(12).toString("hex")}`;
	const channel = await openChannel(connection.client, `bash -c ${shellQuote(watchdogScript(command, cwd, completionMarker))}`);
	const marker = new ExitMarkerFilter(completionMarker);
	const mutatingFileOperation = options.fileOperation === "write" || options.fileOperation === "edit" ? options.fileOperation : undefined;
	const forwardStderr = (data: Buffer) => {
		if (data.length > 0) (options.onStderr ?? options.onData)(data);
	};
	let exitCode: number | null = null;
	let exitSeen = false;
	let timedOut = false;
	let settled = false;
	let forceTimer: NodeJS.Timeout | undefined;
	let stopping = false;
	const stopRemote = () => {
		if (stopping || settled) return;
		stopping = true;
		channel.eof();
		forceTimer = setTimeout(() => channel.close(), 3_000);
	};
	const timer = options.timeout ? setTimeout(() => {
		timedOut = true;
		stopRemote();
	}, options.timeout * 1000) : undefined;
	const onAbort = () => stopRemote();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.signal?.aborted) onAbort();
	channel.stdout.on("data", options.onData);
	channel.stderr.on("data", (data: Buffer) => forwardStderr(marker.push(data)));
	channel.on("exit", (code: number | null) => {
		exitSeen = true;
		exitCode = typeof code === "number" ? code : null;
	});
	return new Promise((resolve, reject) => {
		const disconnected = () => fail(new Error("SSH connection closed"));
		const fail = (error: Error) => {
			connection.client.removeListener("close", disconnected);
			if (settled) return;
			forwardStderr(marker.finish());
			settled = true;
			if (timer) clearTimeout(timer);
			if (forceTimer) clearTimeout(forceTimer);
			options.signal?.removeEventListener("abort", onAbort);
			reject(mutatingFileOperation
				? unknownRemoteFileOutcome(connection.facts.alias, mutatingFileOperation, error)
				: asRemoteCallError(error, "E_DISCONNECTED", `Remote command on ${connection.facts.alias} failed; its outcome is unknown`));
		};
		channel.once("error", fail);
		connection.client.once("close", disconnected);
		channel.once("close", () => {
			connection.client.removeListener("close", disconnected);
			if (settled) return;
			forwardStderr(marker.finish());
			settled = true;
			if (timer) clearTimeout(timer);
			if (forceTimer) clearTimeout(forceTimer);
			options.signal?.removeEventListener("abort", onAbort);
			if (options.signal?.aborted || timedOut) {
				const cause = new Error(options.signal?.aborted ? "Operation aborted" : `timeout:${options.timeout}`);
				if (mutatingFileOperation) reject(unknownRemoteFileOutcome(connection.facts.alias, mutatingFileOperation, cause));
				else if (options.signal?.aborted) reject(new Error("aborted"));
				else reject(new Error(`timeout:${options.timeout}`));
			} else if (!exitSeen && marker.status !== undefined) resolve({ exitCode: marker.status, missingExitStatus: false });
			else if (!exitSeen && options.allowMissingExitStatus) resolve({ exitCode: null, missingExitStatus: true });
			else if (!exitSeen) {
				const error = new RemoteCallError("E_DISCONNECTED", `Remote command on ${connection.facts.alias} ended without an exit status or completion marker; its outcome is unknown`);
				reject(mutatingFileOperation ? unknownRemoteFileOutcome(connection.facts.alias, mutatingFileOperation, error) : error);
			} else if (exitCode === null && mutatingFileOperation) {
				reject(unknownRemoteFileOutcome(connection.facts.alias, mutatingFileOperation, new Error("Remote helper terminated without a numeric exit code")));
			} else resolve({ exitCode, missingExitStatus: false });
		});
		if (!connection.isOpen) disconnected();
	});
}
