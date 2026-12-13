import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, unlink, realpath, readdir, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { SFTPWrapper } from "ssh2";
import { sftpLstat, sftpUnlink } from "./sftp.ts";
import { resolveRemotePath } from "./remote-path.ts";
import type { HostManager } from "./host-manager.ts";

// No overwrite: verify a private sibling before publishing. Never unlink a
// collision. Only an interactive slash command may select a local path.
export async function transfer(sftp:SFTPWrapper, push:boolean, local:string, remote:string,
	progress:(bytes:number)=>void, signal:AbortSignal) {
	const info = push ? await lstat(local) : await sftpLstat(sftp,remote);
	if (!info.isFile()) throw new Error("Only regular files are supported");
	const name = ".pi-transfer-" + randomUUID();
	const temp = push ? posix.join(posix.dirname(remote),name) : join(dirname(local),name);
	const opts = {flags:"wx", mode:0o600} as const;
	const input = push ? createReadStream(local) : sftp.createReadStream(remote);
	const output = push ? sftp.createWriteStream(temp,opts) : createWriteStream(temp,opts);
	let created = false, size = 0;
	output.once("open", () => { created = true; });
	const hash = createHash("sha256");
	const meter = new Transform({ transform(chunk,_,done) {
		size += chunk.length;
		if (size > info.size) return done(new Error("Source grew during transfer"));
		hash.update(chunk); progress(size); done(null,chunk);
	} });
	try {
		await pipeline(input,meter,output,{signal});
		const verify = createHash("sha256");
		const stream = push ? sftp.createReadStream(temp) : createReadStream(temp);
		await pipeline(stream,verify,{signal});
		if (size !== info.size || !hash.digest().equals(verify.read())) throw new Error("Transfer checksum or size mismatch");
		signal.throwIfAborted();
		if (push) {
			await new Promise<void>((ok,fail)=>sftp.rename(temp,remote,error=>error ? fail(error) : ok()));
			created = false;
		} else await link(temp,local);
		return size;
	} finally {
		if (created) await (push ? sftpUnlink(sftp,temp) : unlink(temp)).catch(()=>undefined);
	}
}

// A tree is explicit, create-only and never merged into an existing tree.
// Validate every remote child name before joining it to a local path.
export async function transferTree(sftp:SFTPWrapper, push:boolean, local:string, remote:string,
	progress:(bytes:number)=>void, signal:AbortSignal) {
	let entries=0, total=0;
	async function visit(localPath:string, remotePath:string, depth:number) {
		signal.throwIfAborted();
		if (++entries>10000 || depth>64) throw new Error("Transfer tree limit exceeded");
		const info=push ? await lstat(localPath) : await sftpLstat(sftp,remotePath);
		if (info.isFile()) {
			const size=await transfer(sftp,push,localPath,remotePath,n=>progress(total+n),signal);
			total+=size;
			return;
		}
		if (!info.isDirectory()) throw new Error("Refusing links and special files");
		const names=push ? await readdir(localPath) : await new Promise<string[]>((ok,fail)=>
			sftp.readdir(remotePath,(e,list)=>e ? fail(e) : ok(list.map(x=>x.filename))));
		for (const name of names) {
			if (!name || name==="." || name===".." || /[\x00-\x1f/\\:]/.test(name) || /[. ]$/.test(name) ||
				/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Error("Unsafe transfer entry");
		}
		if (push) await new Promise<void>((ok,fail)=>sftp.mkdir(remotePath,{mode:0o700},e=>e?fail(e):ok()));
		else await mkdir(localPath,{mode:0o700});
		for (const name of names) await visit(join(localPath,name),posix.join(remotePath,name),depth+1);
	}
	await visit(local,remote,0);
	return total;
}

export async function transferCommand(args:string, ctx:ExtensionCommandContext, manager:HostManager) {
	const parts = args.trim().match(/(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/g)?.map(s=>/^["']/.test(s)?s.slice(1,-1):s);
	if (!ctx.hasUI || !parts || parts.length !== 4 || parts.some(p=>!p || /[\x00-\x1f]/.test(p))) {
		throw new Error("Interactive usage: push HOST LOCAL REMOTE | pull HOST REMOTE LOCAL");
	}
	const [action,host,a,b] = parts, push = action === "push", input = push ? a : b;
	const path = input.startsWith("~/") ? resolve(homedir(),input.slice(2)) : resolve(ctx.cwd,input);
	const local = join(await realpath(dirname(path)),basename(path));
	const signal = AbortSignal.timeout(600000);
	await manager.use(host,signal,async conn=>{
		const remote = resolveRemotePath(conn.facts.home,push ? b : a);
		const target = host + ":" + remote;
		const info = push ? await lstat(local) : await sftpLstat(conn.sftp,remote);
		const tree = info.isDirectory();
		if (tree && (local === dirname(local) || remote === "/")) throw new Error("Refusing filesystem roots");
		const title = tree ? "Transfer directory including hidden files? No overwrite; partial tree possible." : "Transfer file (no overwrite)?";
		if (!await ctx.ui.confirm(title,JSON.stringify(push ? [local,target] : [target,local]))) return;
		let last = 0;
		try {
			const size = await (tree ? transferTree : transfer)(conn.sftp,push,local,remote,n=>{
				if (Date.now()-last >= 200) { last=Date.now(); ctx.ui.setStatus("remote-transfer",action+" "+n+" bytes"); }
			}, signal);
			ctx.ui.notify("SHA-256 verified: "+size+" bytes","info");
		} finally { ctx.ui.setStatus("remote-transfer",undefined); }
	});
}
