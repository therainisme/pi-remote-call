import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import type { Duplex } from "node:stream";
import { Client, type ClientChannel, type ConnectConfig, type ServerHostKeyAlgorithm, type SFTPWrapper } from "ssh2";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { asRemoteCallError, RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { ExitMarkerFilter } from "./exit-marker.ts";
import { loadKnownHostEntries, selectServerHostKeyAlgorithms, verifyKnownHostKey, type KnownHostEntry } from "./host-key.ts";
import type { PythonFileRequest } from "./python-files.ts";
import { PYTHON_HELPER_BYTES, PYTHON_HELPER_SHA256, PYTHON_HELPER_SOURCE, helperCacheErrorMessage, pythonHelperCachePath } from "./remote-helper.ts";
import { parsePythonHelperResponse } from "./python-protocol.ts";
import { openProxyCommand, parseProxyJumpDestination } from "./proxy.ts";
import { remoteCommandScript, shellQuote } from "./remote-path.ts";
import { resolveSshConfig, type EffectiveSshConfig } from "./ssh-config.ts";
import type { ConnectionDiagnosticObserver } from "./diagnostics.ts";
import {
	detectImageMimeType,
	sftpAccess,
	sftpMkdirP,
	sftpReadFile,
	sftpRealpath,
	sftpLstat,
	sftpSetStat,
	sftpUnlink,
	sftpWriteFileAtomic,
	sftpWriteNewFile,
} from "./sftp.ts";

export interface RemoteHostFacts {
	alias: string;
	home: string;
	hostname: string;
	user: string;
	platform: string;
	fileMode: "python" | "sftp";
	python?: { path: string; version: string };
	helperCache?: "hit" | "installed" | "inline";
	helperCacheError?: string;
}

type AuthAttempt =
	| { kind: "agent"; agent: string; label: string }
	| { kind: "privateKey"; privateKey: Buffer; label: string };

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

async function openChannel(client: Client, command: string): Promise<ClientChannel> {
	return new Promise((resolve, reject) => client.exec(command, (error, channel) => (error ? reject(error) : resolve(channel))));
}

export function hostProbeScript(): string {
	return `python_path=
python_version=
if python_path=$(command -v python3 2>/dev/null); then
  if ! python_version=$("$python_path" -c 'import sys; print(".".join(map(str, sys.version_info[:3]))) if sys.version_info >= (3, 8) else sys.exit(1)' 2>/dev/null); then
    python_path=
    python_version=
  fi
fi
printf '%s\\n' "$(hostname)" "$(id -un)" "$(uname -s)" "$python_path" "$python_version"
`;
}

export function parseHostProbe(alias: string, home: string, output: string, exitCode: number | null): RemoteHostFacts {
	const [hostname = "", user = "", platform = "", pythonPath = "", pythonVersion = ""] = output.trimEnd().split(/\r?\n/);
	if (exitCode !== 0 || !hostname || !user) {
		throw new RemoteCallError("E_CONNECT", `Connected to ${alias}, but the Bash probe failed`, "Ensure bash, hostname, id, and uname are available remotely");
	}
	const python = pythonPath && pythonVersion ? { path: pythonPath, version: pythonVersion } : undefined;
	return { alias, home, hostname, user, platform, fileMode: python ? "python" : "sftp", ...(python ? { python } : {}) };
}

async function probeHost(client: Client, alias: string, home: string): Promise<RemoteHostFacts> {
	const channel = await openChannel(client, "bash -s");
	let output = "";
	channel.stdout.on("data", (data: Buffer) => (output += data.toString("utf8")));
	channel.end(hostProbeScript());
	const exitCode = await new Promise<number | null>((resolve, reject) => {
		let code: number | null = null;
		channel.on("exit", (value: number | null) => (code = value));
		channel.once("error", reject);
		channel.once("close", () => resolve(code));
	});
	return parseHostProbe(alias, home, output, exitCode);
}

async function connectWithAttempt(
	config: EffectiveSshConfig,
	knownHosts: KnownHostEntry[],
	attempt: AuthAttempt,
	sock?: Duplex,
	hostKeyAlgorithms?: ServerHostKeyAlgorithm[],
	observer?: ConnectionDiagnosticObserver,
): Promise<Client> {
	return new Promise((resolve, reject) => {
		const client = new Client();
		let hostKeyError: RemoteCallError | undefined;
		let settled = false;
		const options: ConnectConfig = {
			host: config.host,
			port: config.port,
			username: config.user,
			readyTimeout: 10_000,
			timeout: 10_000,
			tryKeyboard: false,
			keepaliveInterval: 15_000,
			keepaliveCountMax: 2,
			hostVerifier: (key: Buffer) => {
				observer?.({ hop: config.alias, stage: "transport", status: "passed" });
				observer?.({ hop: config.alias, stage: "hostKey", status: "started" });
				try {
					verifyKnownHostKey(config, knownHosts, key);
					observer?.({ hop: config.alias, stage: "hostKey", status: "passed" });
					observer?.({ hop: config.alias, stage: "authentication", status: "started" });
					return true;
				} catch (error) {
					hostKeyError = error as RemoteCallError;
					return false;
				}
			},
		};
		if (sock) options.sock = sock;
		if (hostKeyAlgorithms) options.algorithms = { serverHostKey: hostKeyAlgorithms };
		if (attempt.kind === "agent") options.agent = attempt.agent;
		else options.privateKey = attempt.privateKey;
		const onError = (error: Error) => {
			client.end();
			if (settled) return;
			settled = true;
			if (hostKeyError) return reject(hostKeyError);
			reject(error);
		};
		client.on("error", onError);
		client.once("ready", () => {
			observer?.({ hop: config.alias, stage: "authentication", status: "passed" });
			settled = true;
			client.removeListener("error", onError);
			client.on("error", () => undefined);
			resolve(client);
		});
		client.connect(options);
	});
}

async function authAttempts(config: EffectiveSshConfig): Promise<AuthAttempt[]> {
	const attempts: AuthAttempt[] = [];
	if (!config.identitiesOnly && config.identityAgent) {
		attempts.push({ kind: "agent", agent: config.identityAgent, label: "ssh-agent" });
	}
	for (const path of config.identityFiles) {
		try {
			attempts.push({ kind: "privateKey", privateKey: await readFile(path), label: path });
		} catch {
			// OpenSSH also skips identity files that do not exist locally.
		}
	}
	return attempts;
}

export function isAuthenticationFailure(error: unknown): boolean {
	if (error instanceof RemoteCallError) return error.code === "E_AUTH";
	const candidate = error as { level?: unknown } | undefined;
	if (candidate?.level === "client-authentication") return true;
	const message = error instanceof Error ? error.message : String(error);
	return /Cannot parse privateKey|encrypted private key|private key.*passphrase|All configured authentication methods failed/i.test(message);
}

export type SshConfigResolver = (specification: string) => Promise<EffectiveSshConfig>;

interface ClientTransport {
	client: Client;
	parents: Client[];
}

function closeClients(clients: Client[]): void {
	for (let index = clients.length - 1; index >= 0; index -= 1) clients[index].end();
}

async function defaultJumpResolver(specification: string): Promise<EffectiveSshConfig> {
	return resolveSshConfig(specification, parseProxyJumpDestination(specification));
}

function forwardOut(client: Client, host: string, port: number): Promise<ClientChannel> {
	return new Promise((resolve, reject) => {
		client.forwardOut("127.0.0.1", 0, host, port, (error, channel) => (error ? reject(error) : resolve(channel)));
	});
}

async function connectClient(
	config: EffectiveSshConfig,
	resolver: SshConfigResolver,
	stack: string[] = [],
	via?: () => Promise<Duplex>,
	observer?: ConnectionDiagnosticObserver,
): Promise<ClientTransport> {
	observer?.({ hop: config.alias, stage: "securityPolicy", status: "started" });
	if (stack.includes(config.alias)) throw new RemoteCallError("E_SSH_CONFIG", `ProxyJump cycle detected at ${config.alias}`);
	if (!via && config.proxyJump && config.proxyCommand) {
		throw new RemoteCallError("E_SSH_CONFIG", `${config.alias} has both ProxyJump and ProxyCommand; use one proxy method`);
	}
	if (config.revokedHostKeys) {
		throw new RemoteCallError(
			"E_UNSUPPORTED_SSH_OPTION",
			`${config.alias} uses RevokedHostKeys/KRL, which this transport cannot enforce`,
			"The connection was refused before authentication. KRL support is required for this alias",
		);
	}
	const hostKeyAlgorithms = selectServerHostKeyAlgorithms(config);
	observer?.({ hop: config.alias, stage: "securityPolicy", status: "passed" });
	let transportDescription = via ? `ProxyJump forwarding for ${config.alias}` : `SSH transport for ${config.alias}`;
	let transportKind: "direct" | "forwarded" | "proxyJump" | "proxyCommand" = via ? "forwarded" : "direct";
	const parents: Client[] = [];
	try {
		// A socket supplied by an explicit ProxyJump list defines this hop's route.
		// Do not apply the hop's own proxy configuration a second time.
		let socketFactory = via;
		if (!socketFactory && config.proxyJump) {
			transportDescription = `ProxyJump transport for ${config.alias}`;
			transportKind = "proxyJump";
			const specifications = config.proxyJump.split(",").map((value) => value.trim()).filter(Boolean);
			if (specifications.length === 0) throw new RemoteCallError("E_SSH_CONFIG", `ProxyJump is empty for ${config.alias}`);
			let previous: Client | undefined;
			for (const specification of specifications) {
				observer?.({ hop: specification, stage: "sshConfig", status: "started" });
				const jumpConfig = await resolver(specification);
				observer?.({ hop: specification, stage: "sshConfig", status: "passed" });
				const upstream = previous;
				const nextVia = upstream ? () => forwardOut(upstream, jumpConfig.host, jumpConfig.port) : undefined;
				const jump = await connectClient(jumpConfig, resolver, [...stack, config.alias], nextVia, observer);
				parents.push(...jump.parents, jump.client);
				previous = jump.client;
			}
			if (!previous) throw new RemoteCallError("E_SSH_CONFIG", `ProxyJump is empty for ${config.alias}`);
			const jump = previous;
			socketFactory = () => forwardOut(jump, config.host, config.port);
		} else if (!socketFactory && config.proxyCommand) {
			transportDescription = `ProxyCommand transport for ${config.alias}`;
			transportKind = "proxyCommand";
			socketFactory = async () => openProxyCommand(config);
		}
		observer?.({ hop: config.alias, stage: "knownHosts", status: "started" });
		const knownHosts = await loadKnownHostEntries(config);
		observer?.({ hop: config.alias, stage: "knownHosts", status: "passed" });
		if (knownHosts.some((entry) => entry.certAuthority) && !knownHosts.some((entry) => !entry.certAuthority)) {
			throw new RemoteCallError(
				"E_UNSUPPORTED_SSH_OPTION",
				`${config.alias} uses CA host certificates, which the ssh2 transport cannot verify during its handshake`,
				"Use a plain verified host key for this alias; do not bypass host-key verification",
			);
		}
		const attempts = await authAttempts(config);
		observer?.({ hop: config.alias, stage: "authentication", status: "started" });
		if (attempts.length === 0) {
			throw new RemoteCallError("E_AUTH", `No local ssh-agent or readable private key found for ${config.alias}`, `Run: ssh ${config.alias}`);
		}
		let lastError: unknown;
		for (const attempt of attempts) {
			try {
			observer?.({ hop: config.alias, stage: "transport", status: "started", transport: transportKind });
				const sock = socketFactory ? await socketFactory() : undefined;
				const client = await connectWithAttempt(config, knownHosts, attempt, sock, hostKeyAlgorithms, observer);
				return { client, parents };
			} catch (error) {
				lastError = error;
				if (error instanceof RemoteCallError && (error.code.startsWith("E_HOST_KEY") || error.code === "E_UNSUPPORTED_SSH_OPTION")) throw error;
			}
		}
		if (isAuthenticationFailure(lastError)) {
			throw new RemoteCallError(
				"E_AUTH",
				`Non-interactive SSH authentication failed for ${config.alias}`,
				`Make ssh ${config.alias} work without a password or passphrase, then retry. Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
				{ cause: lastError },
			);
		}
		throw asRemoteCallError(lastError, "E_CONNECT", `Cannot establish ${transportDescription}`);
	} catch (error) {
		closeClients(parents);
		throw error;
	}
}

export class SshConnection {
	readonly facts: RemoteHostFacts;
	onClose?: () => void;
	private closed = false;
	private helperReady?: Promise<string | undefined>;

	private constructor(
		readonly client: Client,
		readonly sftp: SFTPWrapper,
		facts: RemoteHostFacts,
		readonly parentClients: Client[] = [],
	) {
		this.facts = facts;
		client.on("error", () => undefined);
		client.once("close", () => {
			this.closed = true;
			closeClients(parentClients);
			this.onClose?.();
		});
	}

	static async connect(alias: string, observer?: ConnectionDiagnosticObserver): Promise<SshConnection> {
		observer?.({ hop: alias, stage: "sshConfig", status: "started" });
		const config = await resolveSshConfig(alias);
		observer?.({ hop: alias, stage: "sshConfig", status: "passed" });
		return this.connectResolved(config, defaultJumpResolver, observer);
	}

	static async connectResolved(config: EffectiveSshConfig, resolver: SshConfigResolver = defaultJumpResolver, observer?: ConnectionDiagnosticObserver): Promise<SshConnection> {
		const { client, parents } = await connectClient(config, resolver, [], undefined, observer);
		try {
			observer?.({ hop: config.alias, stage: "sftp", status: "started" });
			const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
				client.sftp((error, value) => (error ? reject(error) : resolve(value))),
			);
			const home = await sftpRealpath(sftp, ".");
			observer?.({ hop: config.alias, stage: "sftp", status: "passed" });
			observer?.({ hop: config.alias, stage: "bash", status: "started" });
			const facts = await probeHost(client, config.alias, home);
			observer?.({ hop: config.alias, stage: "bash", status: "passed" });
			return new SshConnection(client, sftp, facts, parents);
		} catch (error) {
			client.end();
			closeClients(parents);
			throw asRemoteCallError(error, "E_CONNECT", `SSH connected to ${config.alias}, but SFTP/Bash initialization failed`);
		}
	}

	get isOpen(): boolean {
		return !this.closed;
	}

	bashOperations(): BashOperations {
		return {
			exec: (command, cwd, { onData, signal, timeout }) => this.exec(command, cwd, { onData, signal, timeout }),
		};
	}

	readOperations(): ReadOperations {
		return {
			readFile: (path) => sftpReadFile(this.sftp, path),
			access: (path) => sftpAccess(this.sftp, path),
			detectImageMimeType: async (path) => detectImageMimeType(path),
			createReadStream: (path, { signal }) => {
				const stream = this.sftp.createReadStream(path);
				signal?.addEventListener("abort", () => stream.destroy(), { once: true });
				return stream;
			},
		};
	}

	private async writeSftpFile(path: string, content: string, operation: "write" | "edit"): Promise<void> {
		try {
			await sftpWriteFileAtomic(this.sftp, path, content);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (this.closed || /No response from server|Connection lost|write EPIPE|ECONNRESET|Channel closed/i.test(message)) {
				throw unknownRemoteFileOutcome(this.facts.alias, operation, error);
			}
			throw error;
		}
	}

	editOperations(): EditOperations {
		return {
			readFile: (path) => sftpReadFile(this.sftp, path),
			access: (path) => sftpAccess(this.sftp, path, true),
			writeFile: (path, content) => this.writeSftpFile(path, content, "edit"),
		};
	}

	writeOperations(): WriteOperations {
		return {
			writeFile: (path, content) => this.writeSftpFile(path, content, "write"),
			mkdir: (path) => sftpMkdirP(this.sftp, path),
		};
	}

	private async exec(
		command: string,
		cwd: string,
		options: { onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; allowMissingExitStatus?: boolean; fileOperation?: "read" | "write" | "edit" },
	): Promise<{ exitCode: number | null; missingExitStatus: boolean }> {
		if (this.closed) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${this.facts.alias}`);
		if (options.signal?.aborted) throw new Error("Operation aborted");
		const completionMarker = `pi-remote-call-exit-${randomBytes(12).toString("hex")}`;
		const channel = await openChannel(this.client, `bash -c ${shellQuote(watchdogScript(command, cwd, completionMarker))}`);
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
			channel.once("error", (error: Error) => {
				if (settled) return;
				forwardStderr(marker.finish());
				settled = true;
				if (timer) clearTimeout(timer);
				if (forceTimer) clearTimeout(forceTimer);
				options.signal?.removeEventListener("abort", onAbort);
				reject(mutatingFileOperation
					? unknownRemoteFileOutcome(this.facts.alias, mutatingFileOperation, error)
					: asRemoteCallError(error, "E_DISCONNECTED", `Remote command on ${this.facts.alias} failed; its outcome is unknown`));
			});
			channel.once("close", () => {
				if (settled) return;
				forwardStderr(marker.finish());
				settled = true;
				if (timer) clearTimeout(timer);
				if (forceTimer) clearTimeout(forceTimer);
				options.signal?.removeEventListener("abort", onAbort);
				if (options.signal?.aborted || timedOut) {
					const cause = new Error(options.signal?.aborted ? "Operation aborted" : `timeout:${options.timeout}`);
					if (mutatingFileOperation) reject(unknownRemoteFileOutcome(this.facts.alias, mutatingFileOperation, cause));
					else if (options.signal?.aborted) reject(new Error("aborted"));
					else reject(new Error(`timeout:${options.timeout}`));
				} else if (!exitSeen && marker.status !== undefined) resolve({ exitCode: marker.status, missingExitStatus: false });
				else if (!exitSeen && options.allowMissingExitStatus) resolve({ exitCode: null, missingExitStatus: true });
				else if (!exitSeen) {
					const error = new RemoteCallError("E_DISCONNECTED", `Remote command on ${this.facts.alias} ended without an exit status or completion marker; its outcome is unknown`);
					reject(mutatingFileOperation ? unknownRemoteFileOutcome(this.facts.alias, mutatingFileOperation, error) : error);
				} else if (exitCode === null && mutatingFileOperation) {
					reject(unknownRemoteFileOutcome(this.facts.alias, mutatingFileOperation, new Error("Remote helper terminated without a numeric exit code")));
				} else resolve({ exitCode, missingExitStatus: false });
			});
		});
	}

	private async verifyPythonHelper(path: string): Promise<boolean> {
		const python = this.facts.python;
		if (!python) return false;
		const stdoutChunks: Buffer[] = [];
		const source = "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],\"rb\").read()).hexdigest())";
		try {
			const { exitCode } = await this.exec(`${shellQuote(python.path)} -c ${shellQuote(source)} ${shellQuote(path)}`, this.facts.home, {
				onData: (data) => stdoutChunks.push(Buffer.from(data)),
				onStderr: () => undefined,
			});
			return exitCode === 0 && Buffer.concat(stdoutChunks).toString("utf8").trim() === PYTHON_HELPER_SHA256;
		} catch {
			return false;
		}
	}

	private preparePythonHelper(): Promise<string | undefined> {
		if (!this.helperReady) {
			this.helperReady = (async () => {
				const cachePath = pythonHelperCachePath(this.facts.home);
				const cacheDirectory = posix.dirname(cachePath);
				let stage = "inspect cache";
				try {
					const cached = await sftpLstat(this.sftp, cachePath).catch(() => undefined);
					if (cached?.isFile() && cached.size === PYTHON_HELPER_BYTES && (cached.mode & 0o077) === 0) {
						stage = "verify cached helper";
						if (await this.verifyPythonHelper(cachePath)) {
							this.facts.helperCache = "hit";
							delete this.facts.helperCacheError;
							return cachePath;
						}
					}
					stage = "create cache directory";
					await sftpMkdirP(this.sftp, cacheDirectory);
					await sftpSetStat(this.sftp, cacheDirectory, { mode: 0o700 });
					stage = "install helper";
					await sftpWriteFileAtomic(this.sftp, cachePath, PYTHON_HELPER_SOURCE, true);
					await sftpSetStat(this.sftp, cachePath, { mode: 0o600 });
					stage = "verify installed helper";
					if (!await this.verifyPythonHelper(cachePath)) throw new Error("Cached helper hash verification failed");
					this.facts.helperCache = "installed";
					delete this.facts.helperCacheError;
					return cachePath;
				} catch (error) {
					this.facts.helperCache = "inline";
					this.facts.helperCacheError = helperCacheErrorMessage(stage, error, this.facts.home);
					return undefined;
				}
			})();
		}
		return this.helperReady;
	}

	async runPythonFileOperation(request: PythonFileRequest, signal?: AbortSignal): Promise<unknown> {
		const python = this.facts.python;
		if (!python) throw new RemoteCallError("E_REMOTE_HELPER", `Python 3 is not available for ${this.facts.alias}`);
		if (this.closed) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${this.facts.alias}`);
		if (signal?.aborted) throw new Error("Operation aborted");
		const helperPath = await this.preparePythonHelper();
		if (signal?.aborted) throw new Error("Operation aborted");
		const requestPath = posix.join("/tmp", `pi-remote-call-${process.pid}-${randomBytes(12).toString("hex")}.json`);
		let requestCreated = false;
		let remoteCleanup = false;
		try {
			await sftpWriteNewFile(this.sftp, requestPath, JSON.stringify(request));
			requestCreated = true;
			if (signal?.aborted) throw new Error("Operation aborted");
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			const helperCommand = helperPath
				? `${shellQuote(python.path)} ${shellQuote(helperPath)} ${shellQuote(requestPath)}`
				: `${shellQuote(python.path)} -c ${shellQuote(PYTHON_HELPER_SOURCE)} ${shellQuote(requestPath)}`;
			const command = `${helperCommand}; helper_status=$?; rm -f -- ${shellQuote(requestPath)}; exit "$helper_status"`;
			const { exitCode, missingExitStatus } = await this.exec(command, this.facts.home, {
				onData: (data) => stdoutChunks.push(Buffer.from(data)),
				onStderr: (data) => stderrChunks.push(Buffer.from(data)),
				signal,
				allowMissingExitStatus: true,
				fileOperation: request.operation,
			});
			remoteCleanup = !missingExitStatus;
			try {
				return parsePythonHelperResponse(
					this.facts.alias,
					Buffer.concat(stdoutChunks).toString("utf8"),
					Buffer.concat(stderrChunks).toString("utf8"),
					exitCode,
					missingExitStatus,
				);
			} catch (error) {
				const untrustworthy = error instanceof RemoteCallError
					&& (error.code === "E_DISCONNECTED" || (error.code === "E_REMOTE_HELPER" && /returned invalid output/.test(error.message)));
				if (request.operation !== "read" && untrustworthy) {
					throw unknownRemoteFileOutcome(this.facts.alias, request.operation, error);
				}
				throw error;
			}
		} finally {
			if (requestCreated && !remoteCleanup) await sftpUnlink(this.sftp, requestPath).catch(() => undefined);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.client.end();
		closeClients(this.parentClients);
	}
}
