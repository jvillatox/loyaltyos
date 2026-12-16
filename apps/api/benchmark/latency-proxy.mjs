// TCP latency proxy for the §6 benchmark (docs/design/tenancy.md). Forwards
// PostgreSQL traffic between LISTEN and TARGET, delaying each direction by
// LATENCY_MS so a round trip gains ~2×LATENCY_MS. Modeled on the §6 "1 ms
// one-way latency toward Postgres" harness.
//
// Run:
//   node benchmark/latency-proxy.mjs [listenPort=5434] [targetPort=5432] [latencyMs=1]
import net from "node:net";

const LISTEN_PORT = Number(process.argv[2] ?? 5434);
const TARGET_PORT = Number(process.argv[3] ?? 5432);
const TARGET_HOST = process.env.TARGET_HOST ?? "127.0.0.1";
const LATENCY_MS = Number(process.argv[4] ?? 1);

function delayWrite(socket, chunk, ms) {
  if (ms <= 0) {
    socket.write(chunk);
    return;
  }
  setTimeout(() => {
    if (!socket.destroyed) socket.write(chunk);
  }, ms);
}

const server = net.createServer((client) => {
  const upstream = net.connect(TARGET_PORT, TARGET_HOST);
  client.pause();
  upstream.on("connect", () => {
    client.resume();
  });
  client.on("data", (chunk) => delayWrite(upstream, chunk, LATENCY_MS));
  upstream.on("data", (chunk) => delayWrite(client, chunk, LATENCY_MS));
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
});

server.listen(LISTEN_PORT, () => {
  console.log(
    `latency-proxy listening on :${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT} (${LATENCY_MS} ms/direction)`,
  );
});
