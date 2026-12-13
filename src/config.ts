import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RemoteCallError } from "./errors.ts";

export interface RemoteCallConfig {
	version: 1;
	hosts: string[];
	idleTimeoutSeconds?: number;
	maxConcurrentPerHost?: number;
}

export function defaultConfigPath(): string {
	return process.env.PI_REMOTE_CALL_CONFIG || join(homedir(), ".pi", "agent", "pi-remote-call.json");
}

export function parseConfig(text: string): RemoteCallConfig {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new RemoteCallError("E_CONFIG", "Invalid JSON in pi-remote-call.json", undefined, { cause: error });
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new RemoteCallError("E_CONFIG", 'Config must be an object: {"version":1,"hosts":["ssh-alias"]}');
	}
	const candidate = value as Record<string, unknown>;
	for (const key of Object.keys(candidate)) {
		if (!["version", "hosts", "idleTimeoutSeconds", "maxConcurrentPerHost"].includes(key)) throw new RemoteCallError("E_CONFIG", `Unknown config field: ${key}`);
	}
	if (candidate.version !== 1 || !Array.isArray(candidate.hosts)) {
		throw new RemoteCallError("E_CONFIG", 'Config must be an object: {"version":1,"hosts":["ssh-alias"]}');
	}
	const hosts = candidate.hosts.map((host) => {
		if (typeof host !== "string" || !host.trim() || /\s/.test(host) || host.startsWith("-")) {
			throw new RemoteCallError("E_CONFIG", "Every hosts[] entry must be a non-empty SSH alias without whitespace or a leading -");
		}
		return host;
	});
	if (hosts.length === 0) {
		throw new RemoteCallError("E_CONFIG", "hosts[] must contain at least one SSH alias");
	}
	if (new Set(hosts).size !== hosts.length) {
		throw new RemoteCallError("E_CONFIG", "hosts[] contains a duplicate SSH alias");
	}
	const config: RemoteCallConfig = { version: 1, hosts };
	for (const [key, max] of [["idleTimeoutSeconds", 86400], ["maxConcurrentPerHost", 64]] as const) {
		const n = candidate[key];
		if (n === undefined) continue;
		if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > max) {
			throw new RemoteCallError("E_CONFIG", key + " must be an integer from 1 to " + max);
		}
		config[key] = n;
	}
	return config;
}

export function loadConfig(path = defaultConfigPath()): RemoteCallConfig {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		throw new RemoteCallError(
			"E_CONFIG",
			`Cannot read pi-remote-call config: ${path}`,
			`Create it with {\"version\":1,\"hosts\":[\"your-ssh-alias\"]}. See pi-remote-call.json.example.`,
			{ cause: error },
		);
	}
	return parseConfig(text);
}

export function assertKnownHost(config: RemoteCallConfig, host: string): void {
	if (!config.hosts.includes(host)) {
		throw new RemoteCallError("E_UNKNOWN_HOST", `Unknown SSH alias: ${host}`, `Use one of: ${config.hosts.join(", ")}`);
	}
}
