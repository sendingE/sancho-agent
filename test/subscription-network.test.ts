import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { SubscriptionNetwork } from "../src/network/subscription-fetch.js";
const networks: SubscriptionNetwork[] = [];
const servers: Server[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await Promise.all(networks.splice(0).map((n) => n.close())); await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))); });
async function listen(server: Server): Promise<string> {
  servers.push(server); server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("address missing");
  return `http://127.0.0.1:${address.port}`;
}
describe("subscription network", () => {
  it("lets a native image request wait beyond the ordinary header deadline and still cancels it on demand", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!; signals.push(signal); signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const network = new SubscriptionNetwork(async () => ({})); networks.push(network);
    const controller = new AbortController();
    const ordinary = network.fetch("https://example.test").catch(error => error);
    const image = network.fetchImage("https://example.test", { signal: controller.signal }).catch(error => error);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(signals[0]!.aborted).toBe(true); expect(signals[1]!.aborted).toBe(false);
    expect((await ordinary).name).toBe("TimeoutError");
    controller.abort(); expect((await image).name).toBe("AbortError"); expect(signals[1]!.aborted).toBe(true);
  });
  it("redacts proxy credentials in diagnostics", async () => {
    const network = new SubscriptionNetwork(async () => ({ HTTPS_PROXY: "http://name:secret@localhost:8123/private?secret=x" })); networks.push(network);
    expect(await network.route()).toBe("代理 localhost:8123");
  });
  it("re-resolves proxy each request and honors bypass and explicit opt-out", async () => {
    const target = await listen(createServer((_req, res) => res.end("ok")));
    let tunnels = 0;
    const proxy = createServer();
    proxy.on("connect", (req, client, head) => {
      tunnels++;
      const destination = new URL(`http://${req.url}`);
      const socket = connect(Number(destination.port), destination.hostname, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) socket.write(head);
        client.pipe(socket); socket.pipe(client);
      });
      socket.on("error", () => client.destroy()); client.on("error", () => socket.destroy()); client.on("close", () => socket.destroy());
    });
    const address = await listen(proxy);
    let env: NodeJS.ProcessEnv = {};
    const network = new SubscriptionNetwork(async () => env); networks.push(network);
    expect(await (await network.fetch(target)).text()).toBe("ok");
    env = { HTTP_PROXY: address };
    expect(await (await network.fetch(target)).text()).toBe("ok"); expect(tunnels).toBe(1);
    env = { HTTP_PROXY: address, NO_PROXY: "127.0.0.1" };
    expect(await (await network.fetch(target)).text()).toBe("ok"); expect(tunnels).toBe(1);
    env = { HTTP_PROXY: address, NODE_USE_ENV_PROXY: "0" };
    expect(await (await network.fetch(target)).text()).toBe("ok"); expect(tunnels).toBe(1);
  });
  it("propagates cancellation and does not retry a failed POST", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
    const network = new SubscriptionNetwork(async () => ({})); networks.push(network);
    const controller = new AbortController(); controller.abort();
    await expect(network.fetch("https://example.test", { method: "POST", signal: controller.signal })).rejects.toThrow("fetch failed");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
