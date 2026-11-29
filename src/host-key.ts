import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { ServerHostKeyAlgorithm } from "ssh2";
import type { EffectiveSshConfig } from "./ssh-config.ts";
import { RemoteCallError } from "./errors.ts";

export interface KnownHostEntry {
	key: string;
	revoked: boolean;
	certAuthority?: boolean;
}

const SSH2_HOST_KEY_ALGORITHMS = new Set<string>([
	"ssh-ed25519",
	"ecdsa-sha2-nistp256",
	"ecdsa-sha2-nistp384",
	"ecdsa-sha2-nistp521",
	"rsa-sha2-512",
	"rsa-sha2-256",
	"ssh-rsa",
	"ssh-dss",
]);

export function selectServerHostKeyAlgorithms(config: EffectiveSshConfig): ServerHostKeyAlgorithm[] | undefined {
	if (!config.hostKeyAlgorithms?.length) return undefined;
	const selected = [...new Set(config.hostKeyAlgorithms.filter((algorithm): algorithm is ServerHostKeyAlgorithm =>
		SSH2_HOST_KEY_ALGORITHMS.has(algorithm)
	))];
	if (selected.length === 0) {
		throw new RemoteCallError(
			"E_UNSUPPORTED_SSH_OPTION",
			`None of the HostKeyAlgorithms configured for ${config.alias} are supported by the ssh2 transport`,
			"Certificate and security-key host algorithms require separate transport support",
		);
	}
	return selected;
}

export function parseKnownHosts(output: string): KnownHostEntry[] {
	const entries: KnownHostEntry[] = [];
	for (const rawLine of output.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const revoked = line.startsWith("@revoked ");
		const certAuthority = line.startsWith("@cert-authority ");
		if (line.startsWith("@") && !revoked && !certAuthority) continue;
		const fields = line.split(/\s+/);
		for (let i = 0; i < fields.length - 1; i++) {
			if (/^(?:ssh|ecdsa|sk)-/.test(fields[i]) && /^[A-Za-z0-9+/]+={0,3}$/.test(fields[i + 1])) {
				entries.push({ key: fields[i + 1], revoked, ...(certAuthority ? { certAuthority: true } : {}) });
				break;
			}
		}
	}
	return entries;
}

async function lookupKnownHosts(target: string, file: string): Promise<KnownHostEntry[]> {
	if (!existsSync(file)) return [];
	return new Promise((resolve, reject) => {
		execFile("ssh-keygen", ["-F", target, "-f", file], { timeout: 10_000, windowsHide: true }, (error, stdout) => {
			const exitCode = error ? (error as unknown as { code?: unknown }).code : undefined;
			if (error && exitCode !== 1 && exitCode !== "1") {
				// A missing known_hosts file is equivalent to no matching entries.
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve([]);
				return reject(error);
			}
			resolve(parseKnownHosts(stdout));
		});
	});
}

export async function loadKnownHostEntries(config: EffectiveSshConfig): Promise<KnownHostEntry[]> {
	const host = config.hostKeyAlias ?? config.host;
	const targets = config.hostKeyAlias ? [host] : config.port === 22 ? [host] : [`[${host}]:${config.port}`];
	const entries: KnownHostEntry[] = [];
	for (const file of config.knownHostsFiles) {
		for (const target of targets) {
			try {
				entries.push(...(await lookupKnownHosts(target, file)));
			} catch (error) {
				throw new RemoteCallError(
					"E_HOST_KEY_UNKNOWN",
					`Cannot inspect known_hosts for ${config.alias}`,
					`Verify the host once with: ssh ${config.alias}`,
					{ cause: error },
				);
			}
		}
	}
	return [...new Map(entries.map((entry) => [`${entry.revoked}:${entry.certAuthority}:${entry.key}`, entry])).values()];
}

export function verifyKnownHostKey(config: EffectiveSshConfig, entries: KnownHostEntry[], key: Buffer): void {
	const encoded = key.toString("base64");
	const matches = entries.filter((entry) => !entry.certAuthority && entry.key === encoded);
	if (matches.some((entry) => entry.revoked)) {
		throw new RemoteCallError("E_HOST_KEY_CHANGED", `The host key for ${config.alias} is revoked`);
	}
	if (matches.length > 0) return;
	if (entries.some((entry) => entry.certAuthority)) {
		throw new RemoteCallError(
			"E_UNSUPPORTED_SSH_OPTION",
			`${config.alias} uses a CA host certificate, which the ssh2 transport cannot verify during its handshake`,
			"Use a plain verified host key for this alias; do not bypass host-key verification",
		);
	}
	if (entries.length > 0) {
		throw new RemoteCallError(
			"E_HOST_KEY_CHANGED",
			`The presented host key does not match known_hosts for ${config.alias}`,
			`Inspect the change manually with: ssh ${config.alias}`,
		);
	}
	throw new RemoteCallError(
		"E_HOST_KEY_UNKNOWN",
		`No known_hosts entry found for ${config.alias}`,
		`Verify the host once with: ssh ${config.alias}`,
	);
}
