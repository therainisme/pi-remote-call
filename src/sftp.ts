import { randomBytes } from "node:crypto";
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

export function sftpReadFile(sftp: SFTPWrapper, path: string): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		const stream = sftp.createReadStream(path);
		stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
		stream.once("error", reject);
		stream.once("end", () => resolve(Buffer.concat(chunks)));
	});
}

function sftpRename(sftp: SFTPWrapper, source: string, destination: string): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.ext_openssh_rename(source, destination, (error) => {
			if (!error) return resolve();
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

export async function sftpWriteFileAtomic(sftp: SFTPWrapper, path: string, content: string, durable = false): Promise<void> {
	const stats = await sftpStat(sftp, path).catch(() => undefined);
	const temporary = posix.join(
		posix.dirname(path),
		`.pi-remote-call-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
	);
	try {
		await new Promise<void>((resolve, reject) => {
			const stream = sftp.createWriteStream(temporary, { flags: "w", mode: stats ? stats.mode & 0o777 : 0o600 });
			stream.once("error", reject);
			stream.once("close", resolve);
			stream.end(content, "utf8");
		});
		if (durable) await sftpFsyncFile(sftp, temporary);
		await sftpRename(sftp, temporary, path);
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
