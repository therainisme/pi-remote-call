import { markDispatched } from "./deadline.ts";
import { RemoteCallError } from "./errors.ts";
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { InputAttributes, SFTPWrapper, Stats } from "ssh2";

export function sftpRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
	return new Promise((resolve, reject) => sftp.realpath(path, (error, result) => (error ? reject(error) : resolve(result))));
}

export function sftpStat(sftp: SFTPWrapper, path: string): Promise<Stats> {
	return new Promise((resolve, reject) => sftp.stat(path, (error, stats) => (error ? reject(error) : resolve(stats))));
}

export function sftpLstat(sftp: SFTPWrapper, path: string): Promise<Stats> {
	return new Promise((resolve, reject) => sftp.lstat(path, (error, stats) => (error ? reject(error) : resolve(stats))));
}

export function sftpSetStat(sftp: SFTPWrapper, path: string, attributes: InputAttributes): Promise<void> {
	return new Promise((resolve, reject) => sftp.setstat(path, attributes, (error) => (error ? reject(error) : resolve())));
}

export function sftpMkdir(sftp: SFTPWrapper, path: string): Promise<void> {
	return new Promise((resolve, reject) => sftp.mkdir(path, (error) => (error ? reject(error) : resolve())));
}

export function sftpUnlink(sftp: SFTPWrapper, path: string): Promise<void> {
	return new Promise((resolve, reject) => sftp.unlink(path, (error) => (error ? reject(error) : resolve())));
}

export async function sftpAccess(sftp: SFTPWrapper, path: string, write = false): Promise<void> {
	const handle = await new Promise<Buffer>((resolve, reject) =>
		sftp.open(path, write ? "r+" : "r", (error, value) => (error ? reject(error) : resolve(value))),
	);
	await new Promise<void>((resolve, reject) => sftp.close(handle, (error) => (error ? reject(error) : resolve())));
}

export async function sftpMkdirP(sftp: SFTPWrapper, path: string): Promise<void> {
	const normalized = posix.resolve(path);
	const parts = normalized.split("/").filter(Boolean);
	let current = "/";
	for (const part of parts) {
		current = posix.join(current, part);
		try {
			await sftpMkdir(sftp, current);
		} catch (error) {
			const stats = await sftpStat(sftp, current).catch(() => undefined);
			if (!stats?.isDirectory()) throw error;
		}
	}
}

export const MAX_EDIT_BYTES = 8 * 1024 * 1024;

export function sftpReadFile(sftp: SFTPWrapper, path: string, maxBytes = Infinity, signal?: AbortSignal): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const stream = sftp.createReadStream(path);
		let size = 0;
		const abort = () => stream.destroy(new Error("Operation aborted"));
		signal?.addEventListener("abort", abort, { once: true });
		stream.once("close", () => signal?.removeEventListener("abort", abort));
		stream.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) stream.destroy(new RemoteCallError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB"));
			else chunks.push(Buffer.from(chunk));
		});
		stream.once("error", reject);
		stream.once("end", () => resolve(Buffer.concat(chunks)));
		if (signal?.aborted) abort();
	});
}

export function sftpRename(sftp: SFTPWrapper, source: string, destination: string): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.ext_openssh_rename(source, destination, (error) => {
			if (!error) return resolve();
			if ((error as { code?: number }).code !== 8) return reject(error);
			sftp.rename(source, destination, (fallbackError) => (fallbackError ? reject(fallbackError) : resolve()));
		});
	});
}

async function sftpFsyncFile(sftp: SFTPWrapper, path: string): Promise<void> {
	const handle = await new Promise<Buffer>((resolve, reject) =>
		sftp.open(path, "r", (error, value) => (error ? reject(error) : resolve(value))),
	);
	try {
		await new Promise<void>((resolve, reject) =>
			sftp.ext_openssh_fsync(handle, (error) => (error ? reject(error) : resolve())),
		);
	} finally {
		await new Promise<void>((resolve, reject) => sftp.close(handle, (error) => (error ? reject(error) : resolve())));
	}
}

export async function sftpWriteNewFile(sftp: SFTPWrapper, path: string, content: string): Promise<void> {
	let created = false;
	try {
		await new Promise<void>((resolve, reject) => {
			const stream = sftp.createWriteStream(path, { flags: "wx", mode: 0o600 });
			stream.once("open", () => (created = true));
			stream.once("error", reject);
			stream.once("close", resolve);
			stream.end(content, "utf8");
		});
	} catch (error) {
		if (created) await sftpUnlink(sftp, path).catch(() => undefined);
		throw error;
	}
}

async function targetInfo(sftp: SFTPWrapper, path: string) {
	try {
		const stats = await sftpLstat(sftp, path);
		if (!stats.isFile() || (stats.mode & 0o7000)) {
			throw new RemoteCallError("E_REMOTE_METADATA", "SFTP refuses links, special files or special modes: " + path);
		}
		return stats;
	} catch (error) {
		if ((error as { code?: number }).code === 2) return undefined;
		throw error;
	}
}

function signature(stats?: Stats) {
	return stats && [stats.size, stats.mtime, stats.mode, stats.uid, stats.gid].join(":");
}

async function digest(sftp: SFTPWrapper, path: string, signal?: AbortSignal) {
	const hash = createHash("sha256");
	signal?.throwIfAborted();
	const input = sftp.createReadStream(path);
	const abort = () => input.destroy(new Error("Operation aborted"));
	signal?.addEventListener("abort", abort, { once: true });
	try {
		for await (const chunk of input) {
			signal?.throwIfAborted();
			hash.update(chunk);
		}
		return hash.digest("hex");
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

export interface Snapshot { stats?: Stats; hash?: string }

export async function sftpSnapshot(sftp: SFTPWrapper, path: string, signal?: AbortSignal): Promise<Snapshot> {
	const stats = await targetInfo(sftp, path);
	return { stats, hash: stats && await digest(sftp, path, signal) };
}

export async function readForEdit(sftp: SFTPWrapper, path: string, signal?: AbortSignal) {
	const stats = await targetInfo(sftp, path);
	if (!stats) throw new RemoteCallError("E_REMOTE_FILE_CHANGED", "File disappeared: " + path);
	if (stats.size > MAX_EDIT_BYTES) throw new RemoteCallError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB");
	const bytes = await sftpReadFile(sftp, path, MAX_EDIT_BYTES, signal);
	return { bytes, snapshot: { stats, hash: createHash("sha256").update(bytes).digest("hex") } };
}

export async function withMutationLock<T>(sftp: SFTPWrapper, path: string, run: () => Promise<T>): Promise<T> {
	const key = createHash("sha256").update(posix.basename(path)).digest("hex");
	const lock = posix.join(posix.dirname(path), ".pi-remote-call-" + key + ".lock");
	try {
		await sftpWriteNewFile(sftp, lock, "locked");
	} catch (error) {
		if (await sftpLstat(sftp, lock).catch(() => undefined)) {
			throw new RemoteCallError("E_REMOTE_FILE_CHANGED", "Concurrent write or stale lock: " + lock);
		}
		throw error;
	}
	try {
		return await run();
	} finally {
		await sftpUnlink(sftp, lock).catch(() => undefined);
	}
}

export async function sftpWriteFileAtomic(sftp: SFTPWrapper, path: string, content: string, durable = false, expected?: Snapshot, signal?: AbortSignal, onRename?: () => void, createOnly = false): Promise<void> {
	const original = expected ?? await sftpSnapshot(sftp, path, signal);
	if (createOnly && original.stats) throw new RemoteCallError("E_REMOTE_FILE_CHANGED", "Target already exists");
	const temporary = posix.join(posix.dirname(path),
		`.pi-remote-call-${process.pid}-${randomBytes(12).toString("hex")}.tmp`);
	signal?.throwIfAborted();
	await sftpWriteNewFile(sftp, temporary, content);
	try {
		if (durable) await sftpFsyncFile(sftp, temporary);
		if (original.stats && !durable) await sftpSetStat(sftp, temporary, { mode: original.stats.mode & 0o777 });
		const current = await sftpSnapshot(sftp, path, signal);
		if (signature(current.stats) !== signature(original.stats) || current.hash !== original.hash) {
			throw new RemoteCallError("E_REMOTE_FILE_CHANGED", "Target changed; no changes written: " + path);
		}
		signal?.throwIfAborted();
		markDispatched(signal);
		onRename?.();
		if (!original.stats) {
			// SFTP v3 standard rename must fail if the destination exists.
			await new Promise<void>((resolve, reject) => sftp.rename(temporary, path, e => e ? reject(e) : resolve()));
		} else await sftpRename(sftp, temporary, path);
	} catch (error) {
		await sftpUnlink(sftp, temporary).catch(() => undefined);
		throw error;
	}
}

export function detectImageMimeType(path: string): string | null {
	switch (posix.extname(path).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".gif":
			return "image/gif";
		case ".webp":
			return "image/webp";
		default:
			return null;
	}
}
