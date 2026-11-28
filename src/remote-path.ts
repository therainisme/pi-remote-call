import { posix } from "node:path";

export function resolveRemotePath(home: string, input: string, cwd?: string): string {
	const value = input;
	const base = cwd ? resolveRemotePath(home, cwd) : home;
	if (value === "~") return home;
	if (value.startsWith("~/")) return posix.resolve(home, value.slice(2));
	return posix.resolve(base, value || ".");
}

/** Quote one argument for the remote Bash script. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function remoteCommandScript(command: string, cwd: string): string {
	return `${cwd ? `cd -- ${shellQuote(cwd)} || exit $?\n` : ""}${command}`;
}
