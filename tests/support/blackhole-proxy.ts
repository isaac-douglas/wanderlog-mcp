// A TCP proxy whose connections can be made to die silently: no FIN or RST, and nothing through.
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";

export async function blackholeProxy(baseUrl: string) {
  const port = Number(new URL(baseUrl).port);
  const open = new Set<Socket>();
  const links: [Socket, Socket][] = [];
  const server = createServer((client) => {
    const upstream = connect(port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      open.add(socket);
      socket.on("error", () => undefined);
    }
    client.pipe(upstream).pipe(client);
    links.push([client, upstream]);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  return {
    wsBaseUrl: `ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    /** Kills the connections there are; later ones work. */
    blackhole(): void {
      for (const [client, upstream] of links.splice(0)) {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.pause();
        upstream.pause();
      }
    },
    close(): void {
      for (const socket of open) socket.destroy();
      server.close();
    },
  };
}
