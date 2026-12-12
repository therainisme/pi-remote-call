import { assertKnownHost, type RemoteCallConfig } from "./config.ts";
import { asRemoteCallError } from "./errors.ts";
import { SshConnection } from "./transport.ts";

import { waitFor } from "./deadline.ts";
import type { ConnectionDiagnosticObserver } from "./diagnostics.ts";
interface HostEntry {
	pending?: Promise<SshConnection>;
	connection?: SshConnection;
	controller: AbortController;
	users: number;
	idle?: NodeJS.Timeout;
}

export class HostManager {
	private readonly entries = new Map<string, HostEntry>();

	constructor(readonly config: RemoteCallConfig, private readonly idleMs = 300_000) {}

	list(): Array<{ host: string; connected: boolean; home?: string; hostname?: string; user?: string; platform?: string; fileMode?: "python" | "sftp"; pythonVersion?: string; helperCache?: "hit" | "installed" | "inline"; helperCacheError?: string }> {
		return this.config.hosts.map((host) => {
			const connection = this.entries.get(host)?.connection;
			return {
				host,
				connected: connection?.isOpen ?? false,
				...(connection?.isOpen
					? {
						home: connection.facts.home,
						hostname: connection.facts.hostname,
						user: connection.facts.user,
						platform: connection.facts.platform,
						fileMode: connection.facts.fileMode,
						pythonVersion: connection.facts.python?.version,
						...(connection.facts.helperCache ? { helperCache: connection.facts.helperCache } : {}),
						...(connection.facts.helperCacheError ? { helperCacheError: connection.facts.helperCacheError } : {}),
					}
					: {}),
			};
		});
	}

	private open(host: string): HostEntry {
		const entry: HostEntry = { users: 0, controller: new AbortController() };
		this.entries.set(host, entry);
		const remove = () => {
			clearTimeout(entry.idle);
			if (this.entries.get(host) === entry) this.entries.delete(host);
		};
		entry.pending = SshConnection.connect(host, undefined, entry.controller.signal).then(connection => {
			if (entry.controller.signal.aborted) {
				connection.close();
				throw new Error("Connection attempt cancelled for " + host);
			}
			entry.connection = connection;
			entry.pending = undefined;
			connection.onClose = remove;
			return connection;
		}).catch(error => {
			remove();
			throw asRemoteCallError(error, "E_CONNECT", "Cannot connect to " + host);
		});
		return entry;
	}

	async use<T>(host: string, signal: AbortSignal | undefined, run: (connection: SshConnection) => Promise<T>): Promise<T> {
		assertKnownHost(this.config, host);
		signal?.throwIfAborted();
		const entry = this.entries.get(host) ?? this.open(host);
		clearTimeout(entry.idle);
		entry.users++;
		try {
			const connection = entry.connection ?? await waitFor(entry.pending!, signal);
			signal?.throwIfAborted();
			return await run(connection);
		} finally {
			entry.users--;
			if (!entry.users && this.entries.get(host) === entry) {
				if (entry.pending) this.close(host);
				else entry.idle = setTimeout(() => this.close(host), this.idleMs).unref();
			}
		}
	}

	// Never reuse a pooled or in-flight connection for a live diagnostic.
	async diagnose(host: string, observer: ConnectionDiagnosticObserver, signal?: AbortSignal) {
		assertKnownHost(this.config, host);
		signal?.throwIfAborted();
		const pending = SshConnection.connect(host, observer, signal).then(connection => {
			connection.close();
			return connection.facts;
		});
		return waitFor(pending, signal);
	}

	close(host: string): boolean {
		assertKnownHost(this.config, host);
		const entry = this.entries.get(host);
		if (!entry) return false;
		this.entries.delete(host);
		clearTimeout(entry.idle);
		entry.controller.abort();
		entry.connection?.close();
		return true;
	}

	closeAll(): void {
		for (const host of this.entries.keys()) this.close(host);
	}
}
