import { describe, expect, it, vi } from "vitest";
import { parseSystemProxy, runtimeNetworkEnvironment } from "../src/desktop/runtime-network.js";

const systemProxy = `<dictionary> {
  ExceptionsList : <array> {
    0 : localhost
  }
  HTTPEnable : 1
  HTTPPort : 7995
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7995
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
}`;

describe("desktop Runtime Host proxy environment", () => {
  it("supplies the system proxy to a Finder-style empty environment before spawning Node", async () => {
    const inherited = { PATH: "/usr/bin" };
    const result = await runtimeNetworkEnvironment(inherited, "darwin", async () => systemProxy);
    expect(result).toEqual({ PATH: "/usr/bin", HTTP_PROXY: "http://127.0.0.1:7995", HTTPS_PROXY: "http://127.0.0.1:7995", NODE_USE_ENV_PROXY: "1" });
    expect(inherited).toEqual({ PATH: "/usr/bin" });
  });
  it("preserves explicit lowercase proxies, bypass rules and opt-out", async () => {
    const read = vi.fn(async () => systemProxy);
    const explicit = { https_proxy: "http://custom:8080", no_proxy: "localhost" };
    expect(await runtimeNetworkEnvironment(explicit, "darwin", read)).toEqual({ ...explicit, NODE_USE_ENV_PROXY: "1" });
    expect(await runtimeNetworkEnvironment({ NODE_USE_ENV_PROXY: "0" }, "darwin", read)).toEqual({ NODE_USE_ENV_PROXY: "0" });
    expect(read).not.toHaveBeenCalled();
  });
  it("does not apply inactive or nested proxy settings and handles IPv6", () => {
    expect(parseSystemProxy(`<dictionary> {
 HTTPEnable : 0
 HTTPProxy : old.proxy
 HTTPPort : 9999
 Scoped : <dictionary> {
  HTTPSEnable : 1
  HTTPSProxy : ignored.proxy
  HTTPSPort : 8888
 }
}`)).toEqual({});
    expect(parseSystemProxy(systemProxy.replaceAll("127.0.0.1", "::1"))).toEqual({ http: "http://[::1]:7995", https: "http://[::1]:7995" });
  });
  it("leaves other platforms untouched and reports unsupported PAC instead of inventing a route", async () => {
    const read = vi.fn(async () => systemProxy);
    expect(await runtimeNetworkEnvironment({}, "linux", read)).toEqual({});
    expect(read).not.toHaveBeenCalled();
    expect(() => parseSystemProxy(systemProxy.replace("ProxyAutoConfigEnable : 0", "ProxyAutoConfigEnable : 1"))).toThrow("PAC");
    expect(() => parseSystemProxy(systemProxy.replaceAll("7995", "99999"))).toThrow("invalid");
  });
});
