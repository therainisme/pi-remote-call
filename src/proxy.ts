import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { RemoteCallError } from "./errors.ts";
import type { EffectiveSshConfig } from "./ssh-config.ts";

export interface ProxyJumpDestination {
	host: string;
	user?: string;
	port?: number;
}

export function parseProxyJumpDestination(specification: string): ProxyJumpDestination {
	const value = specification.trim();
	if (!value) throw new RemoteCallError("E_SSH_CONFIG", "ProxyJump contains an empty destination");
	const at = value.lastIndexOf("@");
	const user = at >= 0 ? value.slice(0, at) : undefined;
	let address = at >= 0 ? value.slice(at + 1) : value;
	if (!address || user === "") throw new RemoteCallError("E_SSH_CONFIG", `Invalid ProxyJump destination: ${specification}`);
	let host: string;
	let port: number | undefined;
	if (address.startsWith("[")) {
		const close = address.indexOf("]");
		if (close < 0) throw new RemoteCallError("E_SSH_CONFIG", `Invalid ProxyJump destination: ${specification}`);
		host = address.slice(1, close);
		const remainder = address.slice(close + 1);
		if (remainder) {
			if (!remainder.startsWith(":")) throw new RemoteCallError("E_SSH_CONFIG", `Invalid ProxyJump destination: ${specification}`);
			port = Number(remainder.slice(1));
		}
		address = address.slice(close + 1);
	} else {
		const firstColon = address.indexOf(":");
		const lastColon = address.lastIndexOf(":");
		if (firstColon >= 0 && firstColon === lastColon) {
			host = address.slice(0, firstColon);
			port = Number(address.slice(firstColon + 1));
		} else {
			host = address;
		}
	}
	if (!host || (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))) {
		throw new RemoteCallError("E_SSH_CONFIG", `Invalid ProxyJump destination: ${specification}`);
	}
	return { host, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) };
}

export function expandProxyCommand(command: string, config: EffectiveSshConfig): string {
	return command.replace(/%%|%[hprn]/g, (token) => {
		switch (token) {
			case "%%": return "%";
			case "%h": return config.host;
			case "%p": return String(config.port);
			case "%r": return config.user;
			case "%n": return config.alias;
			default: return token;
		}
	});
}

export function openProxyCommand(config: EffectiveSshConfig): Duplex {
	const command = expandProxyCommand(config.proxyCommand ?? "", config);
	const child = spawn(command, { shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	let stderr = "";
	child.stderr.on("data", (data: Buffer) => {
		stderr = (stderr + data.toString("utf8")).slice(-4000);
	});
	child.once("error", (error) => stream.destroy(error));
	child.once("exit", (code) => {
		if (code !== 0 && !stream.destroyed) {
			stream.destroy(new RemoteCallError(
				"E_CONNECT",
				`ProxyCommand for ${config.alias} exited with status ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
			));
		}
	});
	stream.once("close", () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	});
	return stream;
}
