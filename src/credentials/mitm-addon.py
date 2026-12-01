"""Sancho's private, per-invocation mitmdump addon. No flow files or secret logs."""
import asyncio
import base64
import hmac
import ipaddress
import json
import os
import socket
import sys
from urllib.parse import quote, urlsplit
from mitmproxy import ctx, http


class CredentialProxy:
    def __init__(self):
        # Anonymous pipe, not argv, environment, a world-visible socket or a file.
        with os.fdopen(3) as source:
            self.config = json.load(source)
        self.records = self.config["records"]
        self.auth = "Basic " + base64.b64encode(("sancho:" + self.config["nonce"]).encode()).decode()
        self.authenticated = set()
        self.allowed_hosts = {urlsplit(item["target"]).hostname for item in self.records}
        self.requests = 0

    def load(self, loader):
        pass

    async def running(self):
        upstream = self.config.get("upstream")
        if upstream and upstream.get("auth"):
            ctx.options.update(upstream_auth=upstream["auth"])
        # Only the public CA is copied out by Sancho. The key stays in confdir.
        addresses = ctx.master.addons.get("proxyserver").listen_addrs()
        if not addresses:
            raise RuntimeError("Sancho proxy listener unavailable")
        print(json.dumps({"ready": True, "port": addresses[0][1]}), flush=True)
        asyncio.create_task(self.parent_lifetime())

    async def parent_lifetime(self):
        await asyncio.to_thread(sys.stdin.buffer.read)
        ctx.master.shutdown()

    def deny(self, flow, status=403):
        flow.response = http.Response.make(status, b"Sancho credential policy denied this request.", {"Content-Type": "text/plain"})

    def http_connect(self, flow):
        header = flow.request.headers.get("proxy-authorization", "")
        if not hmac.compare_digest(header, self.auth):
            self.deny(flow, 407)
            return
        if flow.request.host not in self.allowed_hosts or flow.request.port != 443:
            self.deny(flow)
            return
        self.authenticated.add(flow.client_conn.id)
        flow.request.headers.pop("proxy-authorization", None)

    def client_disconnected(self, client):
        self.authenticated.discard(client.client.id)

    def requestheaders(self, flow):
        req = flow.request
        if flow.client_conn.id not in self.authenticated or req.scheme != "https" or req.port != 443:
            self.deny(flow)
        elif req.headers.get("upgrade") or req.method == "CONNECT" or req.headers.get("transfer-encoding"):
            self.deny(flow)

    def request(self, flow):
        if flow.response is not None:
            return
        self.requests += 1
        if self.requests > 100:
            self.deny(flow, 429)
            return
        req = flow.request
        url = urlsplit(req.url)
        host = req.headers.get("host", "")
        if host not in (req.host, req.host + ":443") or "%" in url.path or "\\" in url.path or any(part in (".", "..") for part in url.path.split("/")):
            self.deny(flow)
            return
        matches = []
        for record in self.records:
            target = urlsplit(record["target"])
            expected = record["prefix"] + record["placeholder"]
            values = req.headers.get_all(record["header"])
            if values == [expected]:
                if req.host != target.hostname or not url.path.startswith(target.path) or req.method not in record["methods"]:
                    self.deny(flow)
                    return
                matches.append(record)
        # v1 requires exactly one enrolled credential. No unauthenticated tunnel.
        if len(matches) != 1:
            self.deny(flow)
            return
        record = matches[0]
        # Do not forward a placeholder in a second, unrecognised field or body.
        req.headers.pop(record["header"], None)
        untouched = req.url + str(req.headers) + (req.raw_content or b"").decode("latin1")
        if any(item["placeholder"] in untouched for item in self.records):
            self.deny(flow)
            return
        req.headers[record["header"]] = record["prefix"] + record["secret"]
        req.headers.pop("proxy-authorization", None)
        req.headers["accept-encoding"] = "identity"
        flow.metadata["sancho_credential"] = record["id"]

    async def server_connect(self, data):
        host, port = data.server.address
        upstream = self.config.get("upstream")
        if upstream:
            # Only the configured host transport is reachable here. It resolves
            # destinations; request/CONNECT scope and upstream TLS checks remain.
            if host != upstream["host"] or port != upstream["port"]:
                data.server.error = "Sancho upstream transport denied"
            return
        if host not in self.allowed_hosts or port != 443:
            data.server.error = "Sancho destination denied"
            return
        try:
            addresses = await asyncio.to_thread(socket.getaddrinfo, host, port, socket.AF_INET, socket.SOCK_STREAM)
            ips = {row[4][0] for row in addresses}
            if not ips or not all(ipaddress.ip_address(ip).is_global for ip in ips):
                raise ValueError("not public")
            # Pin the checked IP for this connection; keep the original TLS name.
            data.server.sni = host
            data.server.address = (sorted(ips)[0], port)
        except Exception:
            data.server.error = "Sancho DNS policy denied"

    def response(self, flow):
        if flow.metadata.get("sancho_credential") is None:
            return
        response = flow.response
        # Keep v1 bounded and inspectable. No streaming/WebSocket/binary passthrough.
        content_type = response.headers.get("content-type", "").lower()
        if response.status_code == 101 or response.headers.get("content-encoding", "identity") != "identity" or (response.raw_content and not any(kind in content_type for kind in ("json", "text/", "xml"))):
            self.deny(flow, 502)
            return
        values = []
        for item in self.records:
            secret = item["secret"]
            values.extend([secret, quote(secret, safe=""), base64.b64encode(secret.encode()).decode()])
        content = response.content or b""
        for value in values:
            content = content.replace(value.encode(), b"[REDACTED]")
            for key in list(response.headers):
                response.headers[key] = response.headers[key].replace(value, "[REDACTED]")
        response.content = content
        response.headers.pop("set-cookie", None)
        # Erase injected values from flow state before later hooks could log them.
        for item in self.records:
            if flow.request.headers.get(item["header"]) == item["prefix"] + item["secret"]:
                flow.request.headers[item["header"]] = item["prefix"] + item["placeholder"]


addons = [CredentialProxy()]
