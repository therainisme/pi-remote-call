import { createHash } from "node:crypto";
import { posix } from "node:path";
import { executeRemote, openChannel } from "./command.ts";
import { PythonRunner } from "./python-runner.ts";
import { readFile } from "node:fs/promises";
import type { Duplex } from "node:stream";
import { Client, type ClientChannel, type ConnectConfig, type ServerHostKeyAlgorithm, type SFTPWrapper } from "ssh2";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { asRemoteCallError, RemoteCallError, unknownRemoteFileOutcome } from "./errors.ts";
import { loadKnownHostEntries, selectServerHostKeyAlgorithms, verifyKnownHostKey, type KnownHostEntry } from "./host-key.ts";
import type { PythonFileRequest } from "./python-files.ts";
import { openProxyCommand, parseProxyJumpDestination } from "./proxy.ts";
import { resolveSshConfig, type EffectiveSshConfig } from "./ssh-config.ts";
import type { ConnectionDiagnosticObserver } from "./diagnostics.ts";
import {
	detectImageMimeType,
	sftpAccess,
	sftpMkdirP,
	sftpReadFile,
	sftpRealpath,
	sftpWriteFileAtomic,
	readForEdit,
	withMutationLock,
	type Snapshot,
} from "./sftp.ts";

const verified = new WeakMap<Client, string>();
export interface RemoteHostFacts {
	identity?: string;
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

export { watchdogScript } from "./command.ts";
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
	signal?: AbortSignal,
): Promise<Client> {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const client = new Client();
		const abort = () => {
			client.destroy();
			sock?.destroy();
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
		client.once("close", () => {
			signal?.removeEventListener("abort", abort);
			if (!settled) reject(new Error("Connection closed before authentication"));
		});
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
					verified.set(client, createHash("sha256").update(key).digest("base64"));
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
		options.algorithms = {
			...(hostKeyAlgorithms ? { serverHostKey: hostKeyAlgorithms } : {}),
			...(config.compression ? { compress: ["zlib@openssh.com", "none"] } : {}),
		};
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
		try {
			client.connect(options);
		} catch (error) {
			signal?.removeEventListener("abort", abort);
			sock?.destroy();
			reject(error);
		}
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
	signal?: AbortSignal,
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
				const jump = await connectClient(jumpConfig, resolver, [...stack, config.alias], nextVia, observer, signal);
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
				signal?.throwIfAborted();
				observer?.({ hop: config.alias, stage: "transport", status: "started", transport: transportKind });
				const sock = socketFactory ? await socketFactory() : undefined;
				const client = await connectWithAttempt(config, knownHosts, attempt, sock, hostKeyAlgorithms, observer, signal);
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
	configKey = "";
	onClose?: () => void;
	private closed = false;
	private readonly python = new PythonRunner(this);

	private constructor(
		readonly client: Client,
		readonly sftp: SFTPWrapper,
		facts: RemoteHostFacts,
		readonly parentClients: Client[] = [],
	) {
		this.facts = facts;
		client.on("error", () => this.close());
		sftp.on("error", () => this.close());
		sftp.once("close", () => this.close());
		client.once("close", () => {
			this.closed = true;
			closeClients(parentClients);
			this.onClose?.();
		});
	}

	static async connect(alias: string, observer?: ConnectionDiagnosticObserver, signal?: AbortSignal): Promise<SshConnection> {
		observer?.({ hop: alias, stage: "sshConfig", status: "started" });
		const config = await resolveSshConfig(alias, undefined, signal);
		observer?.({ hop: alias, stage: "sshConfig", status: "passed" });
		return this.connectResolved(config, spec => resolveSshConfig(spec, parseProxyJumpDestination(spec), signal), observer, signal);
	}

	static async connectResolved(config: EffectiveSshConfig, resolver: SshConfigResolver = defaultJumpResolver, observer?: ConnectionDiagnosticObserver, signal?: AbortSignal): Promise<SshConnection> {
		const { client, parents } = await connectClient(config, resolver, [], undefined, observer, signal);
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
			const fingerprint = verified.get(client);
			if (!fingerprint) throw new RemoteCallError("E_HOST_KEY_UNKNOWN", "Missing verified SSH key");
			facts.identity = JSON.stringify([config.host, config.port, facts.user, fingerprint]);
			const connection = new SshConnection(client, sftp, facts, parents);
			connection.configKey = JSON.stringify(config);
			return connection;
		} catch (error) {
			client.end();
			closeClients(parents);
			throw asRemoteCallError(error, "E_CONNECT", `SSH connected to ${config.alias}, but SFTP/Bash initialization failed`);
		}
	}

	async checkAlive(): Promise<void> {
		await sftpRealpath(this.sftp, ".");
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

	private readonly mutations = new Set<string>();

	async mutate<T>(path: string, operation: "write" | "edit", signal: AbortSignal, run: () => Promise<T>) {
		signal.throwIfAborted();
		if (this.mutations.has(path)) throw new RemoteCallError("E_REMOTE_FILE_CHANGED", "Concurrent mutation: " + path);
		this.mutations.add(path);
		try {
			if (this.facts.fileMode === "python") return await run();
			if (operation === "write") await sftpMkdirP(this.sftp, posix.dirname(path));
			signal.throwIfAborted();
			return await withMutationLock(this.sftp, path, run);
		} finally {
			this.mutations.delete(path);
		}
	}

	private async writeSftpFile(path: string, content: string, operation: "write" | "edit", signal?: AbortSignal, snapshot?: Snapshot, createOnly = false): Promise<void> {
		let renaming = false;
		try {
			await sftpWriteFileAtomic(this.sftp, path, content, false, snapshot, signal, () => { renaming = true; }, createOnly);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!renaming) throw error;
			if (this.closed || /No response from server|Connection lost|write EPIPE|ECONNRESET|Channel closed/i.test(message)) {
				throw unknownRemoteFileOutcome(this.facts.alias, operation, error);
			}
			throw error;
		}
	}

	editOperations(signal?: AbortSignal): EditOperations {
		let snapshot: Snapshot | undefined;
		return {
			readFile: async (path) => {
				const result = await readForEdit(this.sftp, path, signal);
				snapshot = result.snapshot;
				return result.bytes;
			},
			access: (path) => sftpAccess(this.sftp, path, true),
			writeFile: (path, content) => this.writeSftpFile(path, content, "edit", signal, snapshot),
		};
	}

	writeOperations(signal?: AbortSignal, createOnly = false): WriteOperations {
		return {
			writeFile: (path, content) => this.writeSftpFile(path, content, "write", signal, undefined, createOnly),
			mkdir: (path) => sftpMkdirP(this.sftp, path),
		};
	}

	exec(command: string, cwd: string, options: Parameters<typeof executeRemote>[3]) {
		return executeRemote(this, command, cwd, options);
	}

	runPythonFileOperation(request: PythonFileRequest, signal?: AbortSignal) {
		return this.python.run(request, signal);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.client.end();
		closeClients(this.parentClients);
	}
}
