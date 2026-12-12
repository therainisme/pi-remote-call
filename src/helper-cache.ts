import type { SshConnection } from "./transport.ts";
import { posix } from "node:path";
import { PYTHON_HELPER_BYTES, PYTHON_HELPER_SHA256, PYTHON_HELPER_SOURCE, helperCacheErrorMessage, pythonHelperCachePath } from "./remote-helper.ts";
import { shellQuote } from "./remote-path.ts";
import { sftpLstat, sftpMkdirP, sftpSetStat, sftpWriteFileAtomic } from "./sftp.ts";

export class HelperCache {
	private helperReady?: Promise<string | undefined>;

	constructor(private readonly connection: SshConnection) {}

	private async verifyPythonHelper(path: string): Promise<boolean> {
		const python = this.connection.facts.python;
		if (!python) return false;
		const stdoutChunks: Buffer[] = [];
		const source = "import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],\"rb\").read()).hexdigest())";
		try {
			const { exitCode } = await this.connection.exec(`${shellQuote(python.path)} -c ${shellQuote(source)} ${shellQuote(path)}`, this.connection.facts.home, {
				onData: (data) => stdoutChunks.push(Buffer.from(data)),
				onStderr: () => undefined,
			});
			return exitCode === 0 && Buffer.concat(stdoutChunks).toString("utf8").trim() === PYTHON_HELPER_SHA256;
		} catch {
			return false;
		}
	}

	prepare(): Promise<string | undefined> {
		if (!this.helperReady) {
			this.helperReady = (async () => {
				const cachePath = pythonHelperCachePath(this.connection.facts.home);
				const cacheDirectory = posix.dirname(cachePath);
				let stage = "inspect cache";
				try {
					const cached = await sftpLstat(this.connection.sftp, cachePath).catch(() => undefined);
					if (cached?.isFile() && cached.size === PYTHON_HELPER_BYTES && (cached.mode & 0o077) === 0) {
						stage = "verify cached helper";
						if (await this.verifyPythonHelper(cachePath)) {
							this.connection.facts.helperCache = "hit";
							delete this.connection.facts.helperCacheError;
							return cachePath;
						}
					}
					stage = "create cache directory";
					await sftpMkdirP(this.connection.sftp, cacheDirectory);
					await sftpSetStat(this.connection.sftp, cacheDirectory, { mode: 0o700 });
					stage = "install helper";
					await sftpWriteFileAtomic(this.connection.sftp, cachePath, PYTHON_HELPER_SOURCE, true);
					await sftpSetStat(this.connection.sftp, cachePath, { mode: 0o600 });
					stage = "verify installed helper";
					if (!await this.verifyPythonHelper(cachePath)) throw new Error("Cached helper hash verification failed");
					this.connection.facts.helperCache = "installed";
					delete this.connection.facts.helperCacheError;
					return cachePath;
				} catch (error) {
					this.connection.facts.helperCache = "inline";
					this.connection.facts.helperCacheError = helperCacheErrorMessage(stage, error, this.connection.facts.home);
					return undefined;
				}
			})();
		}
		return this.helperReady;
	}
}
