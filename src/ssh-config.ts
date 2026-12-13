import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { RemoteCallError } from "./errors.ts";

const execFileAsync = promisify(execFile);

export interface EffectiveSshConfig {
	alias: string;
	host: string;
	port: number;
	user: string;
	identityFiles: string[];
	identityAgent?: string;
	identitiesOnly: boolean;
	knownHostsFiles: string[];
	proxyJump?: string;
	proxyCommand?: string;
	hostKeyAlias?: string;
	hostKeyAlgorithms?: string[];
	compression?: boolean;
	revokedHostKeys?: string;
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
	return trimmed;
}

export function splitSshWords(value: string): string[] {
	const words: string[] = [];
	const pattern = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
	for (let match = pattern.exec(value); match; match = pattern.exec(value)) {
		if (match[1] !== undefined) {
			try {
				words.push(JSON.parse(`"${match[1]}"`));
			} catch {
				words.push(match[1]);
			}
		} else {
			words.push(match[2] ?? match[3]);
		}
	}
	return words;
}

function expandHome(path: string): string {
	if (path === "~") return homedir();
	if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
	return path;
}

export function normalizeLocalSshPath(
	path: string,
	platform: NodeJS.Platform = process.platform,
	programData = process.env.ProgramData ?? "C:\\ProgramData",
): string {
	const expanded = expandHome(path);
	if (platform !== "win32") return expanded;
	const drivePath = expanded.match(/^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/);
	if (drivePath) return `${drivePath[1].toUpperCase()}:\\${(drivePath[2] ?? "").replace(/\//g, "\\")}`;
	const programDataPath = expanded.match(/^__PROGRAMDATA__(?:[\\/](.*))?$/i);
	if (programDataPath) {
		return `${programData.replace(/[\\/]+$/, "")}\\${(programDataPath[1] ?? "").replace(/\//g, "\\")}`;
	}
	return expanded;
}

export function parseSshG(alias: string, output: string): EffectiveSshConfig {
	const values = new Map<string, string[]>();
	for (const line of output.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const separator = line.search(/\s/);
		if (separator < 1) continue;
		const key = line.slice(0, separator).toLowerCase();
		const value = line.slice(separator).trim();
		const list = values.get(key) ?? [];
		list.push(value);
		values.set(key, list);
	}
	const one = (key: string): string | undefined => {
		const value = values.get(key)?.[0];
		return value === undefined ? undefined : unquote(value);
	};
	const host = one("hostname");
	if (!host) {
		throw new RemoteCallError("E_SSH_CONFIG", `ssh -G ${alias} returned no hostname`);
	}
	const portText = one("port") ?? "22";
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new RemoteCallError("E_SSH_CONFIG", `Invalid SSH port for ${alias}: ${portText}`);
	}
	const identityFiles = (values.get("identityfile") ?? []).flatMap(splitSshWords).map((path) => normalizeLocalSshPath(path));
	const configuredAgent = one("identityagent");
	let identityAgent = configuredAgent;
	if (configuredAgent?.startsWith("$")) identityAgent = process.env[configuredAgent.slice(1)];
	if (!identityAgent && process.env.SSH_AUTH_SOCK) identityAgent = process.env.SSH_AUTH_SOCK;
	if (!identityAgent && process.platform === "win32") identityAgent = "\\\\.\\pipe\\openssh-ssh-agent";
	if (identityAgent === "none") identityAgent = undefined;
	const knownHostsFiles = [
		...(values.get("userknownhostsfile") ?? []).flatMap(splitSshWords),
		...(values.get("globalknownhostsfile") ?? []).flatMap(splitSshWords),
	].map((path) => normalizeLocalSshPath(path));
	if (knownHostsFiles.length === 0) knownHostsFiles.push(join(homedir(), ".ssh", "known_hosts"));
	const proxyJump = one("proxyjump");
	const hostKeyAlgorithms = one("hostkeyalgorithms")?.split(",").map((value) => value.trim()).filter(Boolean);
	const revokedHostKeysValue = one("revokedhostkeys");
	const revokedHostKeys = revokedHostKeysValue && revokedHostKeysValue.toLowerCase() !== "none"
		? normalizeLocalSshPath(revokedHostKeysValue)
		: undefined;
	return {
		alias,
		host,
		port,
		user: one("user") ?? process.env.USERNAME ?? process.env.USER ?? "root",
		identityFiles: [...new Set(identityFiles)],
		identityAgent,
		...(one("compression") === "yes" ? { compression: true } : {}),
		identitiesOnly: one("identitiesonly") === "yes",
		knownHostsFiles: [...new Set(knownHostsFiles)],
		proxyJump: proxyJump && proxyJump !== "none" ? proxyJump : undefined,
		proxyCommand: one("proxycommand") && one("proxycommand") !== "none" ? one("proxycommand") : undefined,
		hostKeyAlias: one("hostkeyalias"),
		...(hostKeyAlgorithms?.length ? { hostKeyAlgorithms } : {}),
		...(revokedHostKeys ? { revokedHostKeys } : {}),
	};
}

export async function resolveSshConfig(
	alias: string,
	destination?: { host: string; user?: string; port?: number },
	signal?: AbortSignal,
): Promise<EffectiveSshConfig> {
	try {
		const args = ["-G"];
		if (destination?.user) args.push("-l", destination.user);
		if (destination?.port !== undefined) args.push("-p", String(destination.port));
		args.push(destination?.host ?? alias);
		const { stdout } = await execFileAsync("ssh", args, {
			timeout: 10_000,
			signal,
			windowsHide: true,
			maxBuffer: 4 * 1024 * 1024,
		});
		return parseSshG(alias, stdout);
	} catch (error) {
		throw new RemoteCallError(
			"E_SSH_CONFIG",
			`Cannot resolve SSH alias ${alias} with ssh -G`,
			`Run: ssh -G ${alias}`,
			{ cause: error },
		);
	}
}
