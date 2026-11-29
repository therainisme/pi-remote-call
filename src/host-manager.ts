import { assertKnownHost, type RemoteCallConfig } from "./config.ts";
import { asRemoteCallError } from "./errors.ts";
import { SshConnection } from "./transport.ts";

import type { ConnectionDiagnosticObserver } from "./diagnostics.ts";
interface HostEntry {
	pending?: Promise<SshConnection>;
	connection?: SshConnection;
	cancelled?: boolean;
}

export class HostManager {
	private readonly entries = new Map<string, HostEntry>();

	constructor(readonly config: RemoteCallConfig) {}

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

	async get(host: string, observer?: ConnectionDiagnosticObserver): Promise<SshConnection> {
		assertKnownHost(this.config, host);
		const existing = this.entries.get(host);
		if (existing?.connection?.isOpen) return existing.connection;
		if (existing?.pending) return existing.pending;
		const entry: HostEntry = {};
		const pending = SshConnection.connect(host, observer)
			.then((connection) => {
				entry.pending = undefined;
				if (entry.cancelled) {
					connection.close();
					throw new Error(`Connection attempt cancelled for ${host}`);
				}
				entry.connection = connection;
				connection.onClose = () => {
					if (this.entries.get(host) === entry) this.entries.delete(host);
				};
				return connection;
			})
			.catch((error) => {
				if (this.entries.get(host) === entry) this.entries.delete(host);
				throw asRemoteCallError(error, "E_CONNECT", `Cannot connect to ${host}`);
			});
		entry.pending = pending;
		this.entries.set(host, entry);
		return pending;
	}

	close(host: string): boolean {
		assertKnownHost(this.config, host);
		const entry = this.entries.get(host);
		if (!entry) return false;
		entry.cancelled = true;
		this.entries.delete(host);
		entry.connection?.close();
		return true;
	}

	closeAll(): void {
		for (const entry of this.entries.values()) {
			entry.cancelled = true;
			entry.connection?.close();
		}
		this.entries.clear();
	}
}
