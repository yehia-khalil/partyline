import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";

// Each Codex thread gets a private endpoint permanently bound to one room.
// Rebuild requests so batches, extra fields and alternative RPC methods cannot bypass the check.
export async function openGateway(origin, token, fetcher = fetch) {
	const secret = randomUUID();
	const rooms = new Map();
	const server = createServer(async (req, res) => {
		const reject = (status) => res.writeHead(status).end();
		const room = rooms.get(req.url);
		if (room === undefined || req.method !== "POST" || req.headers.authorization !== "Bearer " + secret)
			return reject(403);
		try {
			let body = "";
			req.setEncoding("utf8");
			for await (const chunk of req) {
				body += chunk;
				if (body.length > 65536) return reject(413);
			}
			const { id, method, params } = JSON.parse(body);
			if (method === "tools/call") {
				if (!room || params?.name !== "read_messages" || params.arguments?.room !== room) return reject(403);
			} else if (
				![
					"initialize",
					"notifications/initialized",
					"ping",
					"tools/list",
					"resources/list",
					"resources/templates/list",
				].includes(method)
			)
				return reject(403);
			const response = await fetcher(origin + "/mcp", {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(10000),
				headers: {
					Authorization: "Bearer " + token,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": req.headers["mcp-protocol-version"] ?? "2025-06-18",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
			});
			const data = await response.text();
			res
				.writeHead(response.status, { "Content-Type": response.headers.get("content-type") ?? "application/json" })
				.end(data);
		} catch {
			reject(502);
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return {
		secret,
		bind(room) {
			const path = "/" + randomUUID();
			rooms.set(path, room);
			return "http://127.0.0.1:" + server.address().port + path;
		},
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}
