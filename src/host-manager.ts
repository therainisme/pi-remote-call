import { assertKnownHost, type RemoteCallConfig } from "./config.ts";
import { asRemoteCallError, RemoteCallError } from "./errors.ts";
import { SshConnection } from "./transport.ts";

import { resolveSshConfig } from "./ssh-config.ts";
import { Slots } from "./slots.ts";
import { waitFor } from "./deadline.ts";
import type { ConnectionDiagnosticObserver } from "./diagnostics.ts";
interface HostEntry {
	pending?: Promise<SshConnection>;
	connection?: SshConnection;
	controller: AbortController;
	users: number;
	idle?: NodeJS.Timeout;
	lastUsed: number;
	heat: number;
	probe?: Promise<boolean>;
}

export class HostManager {
	private readonly entries = new Map<string, HostEntry>();

	private readonly slots = new Map<string, Slots>();
	private readonly lifetime = new AbortController();
	private readonly epochs = new Map<string,AbortController>();
	private reloading = false;

	async reload(next: RemoteCallConfig, forget: (host:string) => void) {
		if (this.reloading) throw new Error("Reload already in progress");
		this.reloading = true;
		try {
			const changed = new Set<string>();
			await Promise.all(this.config.hosts.map(async host => {
				const entry = this.entries.get(host);
				if (!next.hosts.includes(host) || entry?.pending) changed.add(host);
				else if (entry?.connection && JSON.stringify(await resolveSshConfig(host)) !== entry.connection.configKey) changed.add(host);
			}));
			this.lifetime.signal.throwIfAborted();
			for (const host of changed) {
				this.epochs.get(host)?.abort(new RemoteCallError("E_CLOSED", "SSH alias changed"));
				this.epochs.delete(host);
				this.close(host);
				this.slots.delete(host);
				forget(host);
			}
			const update = JSON.stringify(this.config) !== JSON.stringify(next);
			const idleChanged = this.config.idleTimeoutSeconds !== next.idleTimeoutSeconds;
			this.config = next;
			for (const [host,slots] of this.slots) {
				slots.resize(next.maxConcurrentPerHost ?? 6);
				const entry = this.entries.get(host);
				if (idleChanged && entry?.idle && !entry.users && !entry.probe) {
					clearTimeout(entry.idle);
					this.schedule(host,entry);
				}
			}
			return update;
		} finally { this.reloading = false; }
	}
	constructor(public config: RemoteCallConfig, private readonly idleMs?: number) {}

	private admit<T>(host: string, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
		assertKnownHost(this.config, host);
		const life = this.lifetime.signal;
		if (!this.epochs.has(host)) this.epochs.set(host,new AbortController());
		const epoch = this.epochs.get(host)!.signal;
		const combined = AbortSignal.any(signal ? [life,epoch,signal] : [life,epoch]);
		let slots = this.slots.get(host);
		if (!slots) {
			slots = new Slots(this.config.maxConcurrentPerHost ?? 6);
			this.slots.set(host, slots);
		}
		return slots.run(combined, () => run(combined));
	}

	// Old managers reject future calls, even through stale tool handles.
	retire() {
		this.lifetime.abort(new RemoteCallError("E_CLOSED", "Configuration retired"));
		this.closeAll();
	}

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
		const entry: HostEntry = { users: 0, controller: new AbortController(), lastUsed: Date.now(), heat: 0 };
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
		return this.admit(host, signal, async active => {
			const cached = this.entries.get(host);
			// Only replace a transport before handing it to the operation. Never
			// catch and retry a failed callback: the server may have committed it.
			if (cached?.connection && !cached.connection.isOpen) this.close(host);
			else if (cached?.connection && !cached.users && Date.now() - cached.lastUsed >= 30_000) {
				clearTimeout(cached.idle);
				const entry = cached;
				entry.probe ??= waitFor(cached.connection.checkAlive(), AbortSignal.timeout(4000))
					.then(() => true, () => false).then(ok => {
						entry.probe = undefined;
						if (this.entries.get(host) === entry && !entry.users) {
							if (ok) this.schedule(host, entry);
							else this.close(host);
						}
						return ok;
					});
				await waitFor(entry.probe, active);
			}
			active.throwIfAborted();
			return this.borrow(host, active, run);
		});
	}

	private schedule(host: string, entry: HostEntry) {
		const seconds = this.config.idleTimeoutSeconds ?? Math.min(900, 300 + 60 * entry.heat);
		entry.idle = setTimeout(() => this.close(host), this.idleMs ?? seconds * 1000).unref();
	}

	private async borrow<T>(host: string, signal: AbortSignal, run: (connection: SshConnection) => Promise<T>) {
		const entry = this.entries.get(host) ?? this.open(host);
		if (entry.connection) entry.heat = Date.now() - entry.lastUsed < 60_000 ? Math.min(10, entry.heat + 1) : 0;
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
				else {
					entry.lastUsed = Date.now();
					this.schedule(host, entry);
				}
			}
		}
	}

	// Never reuse a pooled or in-flight connection for a live diagnostic.
	async diagnose(host: string, observer: ConnectionDiagnosticObserver, signal?: AbortSignal) {
		return this.admit(host, signal, active => {
			const pending = SshConnection.connect(host, observer, active).then(connection => {
				connection.close();
				return connection.facts;
			});
			return waitFor(pending, active);
		});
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
