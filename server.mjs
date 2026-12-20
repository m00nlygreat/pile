import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import realtime from "./lib/realtime-server.cjs";

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
}

const port = Number(option("--port", process.env.PORT || "3000"));
const hostname = option("--hostname", process.env.HOSTNAME || "localhost");
const dev = args.includes("--dev") || (!args.includes("--production") && process.env.NODE_ENV !== "production");
process.env.NODE_ENV = dev ? "development" : "production";
const { default: next } = await import("next");
process.env.PILE_REALTIME_INTERNAL_TOKEN = randomBytes(32).toString("hex");
const internalHost = hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
process.env.PILE_REALTIME_INTERNAL_URL = `http://${internalHost.includes(":") ? `[${internalHost}]` : internalHost}:${port}`;
const server = createServer();
const addServerListener = server.on.bind(server);
server.on = (event, listener) => {
  if (event !== "upgrade" && event !== "request") return addServerListener(event, listener);
  return addServerListener(event, function (request, second, third) {
    let pathname = "";
    try {
      pathname = new URL(request.url || "/", "http://localhost").pathname;
    } catch {}
    if (pathname === "/api/realtime" && (event === "upgrade" || request.method === "POST")) return;
    return listener.call(this, request, second, third);
  });
};
const app = next({ dev, hostname, port, httpServer: server });
const handle = app.getRequestHandler();

realtime.attachRealtimeServer(server);
server.on("request", (request, response) => handle(request, response));

await app.prepare();
server.listen(port, hostname, () => {
  console.log(`> Pile listening on http://${hostname}:${port} (${dev ? "development" : "production"})`);
});
