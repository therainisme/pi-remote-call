import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { asRemoteCallError, RemoteCallError } from "./errors.ts";
import { loadKnownHostEntries, verifyKnownHostKey, type KnownHostEntry } from "./host-key.ts";
import type { PythonFileRequest } from "./python-files.ts";
import { PYTHON_HELPER_BYTES, PYTHON_HELPER_SHA256, PYTHON_HELPER_SOURCE, pythonHelperCachePath } from "./remote-helper.ts";
import { parsePythonHelperResponse } from "./python-protocol.ts";
import { remoteCommandScript, shellQuote } from "./remote-path.ts";
import { resolveSshConfig, type EffectiveSshConfig } from "./ssh-config.ts";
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
}

type AuthAttempt =
	| { kind: "agent"; agent: string; label: string }
	| { kind: "privateKey"; privateKey: Buffer; label: string };

export function watchdogScript(command: string, cwd: string): string {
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
exit "$status"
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
): Promise<Client> {
	return new Promise((resolve, reject) => {
		const client = new Client();
		let hostKeyError: RemoteCallError | undefined;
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
				try {
					verifyKnownHostKey(config, knownHosts, key);
					return true;
				} catch (error) {
					hostKeyError = error as RemoteCallError;
					return false;
				}
			},
		};
		if (attempt.kind === "agent") options.agent = attempt.agent;
		else options.privateKey = attempt.privateKey;
		const onError = (error: Error) => {
			client.end();
			if (hostKeyError) return reject(hostKeyError);
			reject(error);
		};
		client.once("error", onError);
		client.once("ready", () => {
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

export class SshConnection {
	readonly facts: RemoteHostFacts;
	onClose?: () => void;
	private closed = false;
	private helperReady?: Promise<string | undefined>;

	private constructor(
		readonly client: Client,
		readonly sftp: SFTPWrapper,
		facts: RemoteHostFacts,
	) {
		this.facts = facts;
		client.on("error", () => undefined);
		client.once("close", () => {
			this.closed = true;
			this.onClose?.();
		});
	}

	static async connect(alias: string): Promise<SshConnection> {
		const config = await resolveSshConfig(alias);
		if (config.proxyJump || config.proxyCommand) {
			throw new RemoteCallError(
				"E_UNSUPPORTED_SSH_OPTION",
				`${alias} uses ProxyJump or ProxyCommand, which is not implemented in this version`,
				"Use a direct SSH alias for this host",
			);
		}
		const knownHosts = await loadKnownHostEntries(config);
		const attempts = await authAttempts(config);
		if (attempts.length === 0) {
			throw new RemoteCallError("E_AUTH", `No local ssh-agent or readable private key found for ${alias}`, `Run: ssh ${alias}`);
		}
		let lastError: unknown;
		for (const attempt of attempts) {
			let client: Client;
			try {
				client = await connectWithAttempt(config, knownHosts, attempt);
			} catch (error) {
				lastError = error;
				if (error instanceof RemoteCallError && error.code.startsWith("E_HOST_KEY")) throw error;
				continue;
			}
			try {
				const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
					client.sftp((error, value) => (error ? reject(error) : resolve(value))),
				);
				const home = await sftpRealpath(sftp, ".");
				const facts = await probeHost(client, alias, home);
				return new SshConnection(client, sftp, facts);
			} catch (error) {
				client.end();
				throw asRemoteCallError(error, "E_CONNECT", `SSH connected to ${alias}, but SFTP/Bash initialization failed`);
			}
		}
		throw new RemoteCallError(
			"E_AUTH",
			`Non-interactive SSH authentication failed for ${alias}`,
			`Make ssh ${alias} work without a password or passphrase, then retry. Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
			{ cause: lastError },
		);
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

	editOperations(): EditOperations {
		return {
			readFile: (path) => sftpReadFile(this.sftp, path),
			access: (path) => sftpAccess(this.sftp, path, true),
			writeFile: (path, content) => sftpWriteFileAtomic(this.sftp, path, content),
		};
	}

	writeOperations(): WriteOperations {
		return {
			writeFile: (path, content) => sftpWriteFileAtomic(this.sftp, path, content),
			mkdir: (path) => sftpMkdirP(this.sftp, path),
		};
	}

	private async exec(
		command: string,
		cwd: string,
		options: { onData: (data: Buffer) => void; onStderr?: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
	): Promise<{ exitCode: number | null }> {
		if (this.closed) throw new RemoteCallError("E_CLOSED", `SSH connection is closed for ${this.facts.alias}`);
		if (options.signal?.aborted) throw new Error("Operation aborted");
		const channel = await openChannel(this.client, `bash -c ${shellQuote(watchdogScript(command, cwd))}`);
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
		channel.stderr.on("data", options.onStderr ?? options.onData);
		channel.on("exit", (code: number | null) => {
			exitSeen = true;
			exitCode = typeof code === "number" ? code : null;
		});
		return new Promise((resolve, reject) => {
			channel.once("error", (error: Error) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				if (forceTimer) clearTimeout(forceTimer);
				options.signal?.removeEventListener("abort", onAbort);
				reject(asRemoteCallError(error, "E_DISCONNECTED", `Remote command on ${this.facts.alias} failed; its outcome is unknown`));
			});
			channel.once("close", () => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				if (forceTimer) clearTimeout(forceTimer);
				options.signal?.removeEventListener("abort", onAbort);
				if (options.signal?.aborted) reject(new Error("aborted"));
				else if (timedOut) reject(new Error(`timeout:${options.timeout}`));
				else if (!exitSeen) reject(new RemoteCallError("E_DISCONNECTED", `Remote command on ${this.facts.alias} ended without an exit status; its outcome is unknown`));
				else resolve({ exitCode });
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
				try {
					const cached = await sftpLstat(this.sftp, cachePath).catch(() => undefined);
					if (cached?.isFile() && cached.size === PYTHON_HELPER_BYTES && (cached.mode & 0o077) === 0 && await this.verifyPythonHelper(cachePath)) {
						this.facts.helperCache = "hit";
						return cachePath;
					}
					await sftpMkdirP(this.sftp, cacheDirectory);
					await sftpSetStat(this.sftp, cacheDirectory, { mode: 0o700 });
					await sftpWriteFileAtomic(this.sftp, cachePath, PYTHON_HELPER_SOURCE, true);
					await sftpSetStat(this.sftp, cachePath, { mode: 0o600 });
					if (!await this.verifyPythonHelper(cachePath)) throw new Error("Cached helper hash verification failed");
					this.facts.helperCache = "installed";
					return cachePath;
				} catch {
					this.facts.helperCache = "inline";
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
			const { exitCode } = await this.exec(command, this.facts.home, {
				onData: (data) => stdoutChunks.push(Buffer.from(data)),
				onStderr: (data) => stderrChunks.push(Buffer.from(data)),
				signal,
			});
			remoteCleanup = true;
			return parsePythonHelperResponse(
				this.facts.alias,
				Buffer.concat(stdoutChunks).toString("utf8"),
				Buffer.concat(stderrChunks).toString("utf8"),
				exitCode,
			);
		} finally {
			if (requestCreated && !remoteCleanup) await sftpUnlink(this.sftp, requestPath).catch(() => undefined);
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.client.end();
	}
}
