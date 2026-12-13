import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import type { EffectiveSshConfig } from "../src/ssh-config.ts";

// Loopback only. Each direction gets half an RTT without serializing chunks.
export async function delayed(config:EffectiveSshConfig, rtt:number, run:(target:EffectiveSshConfig)=>Promise<void>) {
	if (config.host !== "127.0.0.1" || !Number.isInteger(rtt) || rtt < 0 || rtt > 500) throw Error("Invalid loopback RTT");
	if (!rtt) return run(config);
	const sockets = new Set<Socket>();
	const server = createServer(client => {
		const upstream = connect(config.port,config.host);
		const link = (a:Socket,b:Socket) => {
			sockets.add(a);
			a.setNoDelay();
			a.on("data",chunk=>setTimeout(()=>{ if (!b.destroyed) b.write(chunk); },rtt/2));
			a.on("error",()=>b.destroy());
			a.on("close",()=>{ sockets.delete(a); b.destroy(); });
		};
		link(client,upstream); link(upstream,client);
	});
	server.listen(0,"127.0.0.1");
	await once(server,"listening");
	try {
		const addr = server.address();
		if (!addr || typeof addr === "string") throw Error("No proxy port");
		await run({...config,port:addr.port,hostKeyAlias:"[127.0.0.1]:"+config.port});
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
	}
}
