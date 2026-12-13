import { markDispatched } from "./deadline.ts";
import type { SshConnection } from "./transport.ts";
import { randomBytes } from "node:crypto";
import { asRemoteCallError, RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { ExitMarkerFilter } from "./exit-marker.ts";
import { remoteCommandScript, shellQuote } from "./remote-path.ts";
import type { Client, ClientChannel } from "ssh2";

export function watchdogScript(command: string, cwd: string, completionMarker?: string, input: boolean | number = false, scriptBytes = 0): string {
	// Read the full frame before starting the child. The remaining channel is
	// reserved for the cancellation watchdog. A sentinel preserves final LFs.
	const bytes = scriptBytes || (typeof input === "number" ? input : 0);
	const frame = bytes ? [
		'payload=$(head -c ' + bytes + ' && printf .) || exit 125',
		'payload=${payload%.}',
		'(LC_ALL=C; [ "${#payload}" -eq ' + bytes + ' ]) || exit 125',
		"",
	].join("\n") : input ? "IFS= read -r payload || exit 125\n" : "";
	const invoke = scriptBytes ? `bash -c 'source /dev/fd/4' 4<<<"$payload" </dev/null` :
		"bash -c " + shellQuote(command) + (input ? ' <<<"$payload"' : " </dev/null");
	return `${remoteCommandScript("", cwd)}${frame}exec 3>&2 2>/dev/null
set -m
${invoke} 2>&3 3>&- &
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
exec 2>&3 3>&-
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
	options: { stop?: AbortSignal; input?: string; onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; allowMissingExitStatus?: boolean; fileOperation?: "read" | "write" | "edit" },
): Promise<{ exitCode: number | null; missingExitStatus: boolean }> {
	if (!connection.isOpen) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${connection.facts.alias}`);
	if (options.signal?.aborted) throw new Error("Operation aborted");
	const completionMarker = `pi-remote-call-exit-${randomBytes(12).toString("hex")}`;
	const mutation = options.fileOperation === "write" || options.fileOperation === "edit";
	if (mutation && options.input === undefined) markDispatched(options.signal);
	const scriptBytes = options.input === undefined && !options.fileOperation && Buffer.byteLength(shellQuote(command)) > 24 * 1024 ? Buffer.byteLength(command) : 0;
	const frame = scriptBytes ? command : options.input;
	if (frame?.includes("\0")) throw new Error("NUL in request");
	const wrapper = watchdogScript(command, cwd, completionMarker, options.input ? Buffer.byteLength(options.input) : false, scriptBytes);
	const channel = await openChannel(connection.client, "bash -c " + shellQuote(wrapper));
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
	options.stop?.addEventListener("abort", onAbort, { once: true });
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
			options.stop?.removeEventListener("abort", onAbort);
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
			options.stop?.removeEventListener("abort", onAbort);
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
			} else if (exitCode === null) {
				const error = new RemoteCallError("E_DISCONNECTED", "Remote process terminated without a numeric exit code; outcome unknown");
				reject(mutatingFileOperation ? unknownRemoteFileOutcome(connection.facts.alias, mutatingFileOperation, error) : error);
			} else resolve({ exitCode, missingExitStatus: false });
		});
		if (!connection.isOpen) disconnected();
		else if (frame !== undefined && !options.signal?.aborted) {
			if (mutation) markDispatched(options.signal);
			channel.write(frame);
		}
	});
}
