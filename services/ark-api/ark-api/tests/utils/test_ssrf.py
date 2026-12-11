import http.server
import socket
import threading
import unittest
from unittest.mock import patch

import httpx

from ark_api.utils.ssrf import BlockedURLError, guarded_transport, validate_proxy_target


def resolves_to(*ips):
    answers = list(ips)

    def resolver(host, port, *args, **kwargs):
        ip = answers.pop(0) if len(answers) > 1 else answers[0]
        family = socket.AF_INET6 if ":" in ip else socket.AF_INET
        return [(family, socket.SOCK_STREAM, 6, "", (ip, port))]

    return patch("socket.getaddrinfo", side_effect=resolver)


def unresolvable():
    return patch("socket.getaddrinfo", side_effect=socket.gaierror("no such host"))


class OkHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass


class TestValidateProxyTarget(unittest.IsolatedAsyncioTestCase):
    async def test_allows_hostnames_and_loopback(self):
        with resolves_to("93.184.216.34"):
            for url in [
                "https://api.example.com/mcp",
                "http://localhost:8000/mcp",
                "http://127.0.0.1:9000/",
            ]:
                await validate_proxy_target(url)

    async def test_allows_hostname_that_resolves_to_a_private_cluster_ip(self):
        with resolves_to("10.96.12.34"):
            await validate_proxy_target("http://a2a.default.svc.cluster.local:8080/")

    async def test_blocks_metadata_private_literals_and_bad_schemes(self):
        for url in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[fd00:ec2::254]/latest/meta-data/",
            "http://10.0.0.1/",
            "http://192.168.1.5/",
            "file:///etc/passwd",
            "ftp://example.com/",
            "no-scheme.example.com/path",
        ]:
            with self.subTest(url=url), self.assertRaises(BlockedURLError):
                await validate_proxy_target(url)

    async def test_blocks_hostname_that_resolves_to_metadata(self):
        for ip in ["169.254.169.254", "fd00:ec2::254"]:
            with self.subTest(ip=ip), resolves_to(ip), self.assertRaises(BlockedURLError):
                await validate_proxy_target("http://rebind.attacker.example/")

    async def test_fails_closed_when_the_host_does_not_resolve(self):
        with unresolvable(), self.assertRaises(BlockedURLError):
            await validate_proxy_target("http://missing.example/")


class TestGuardedTransport(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), OkHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.port = self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    async def get(self, url):
        async with httpx.AsyncClient(transport=guarded_transport(), timeout=5) as client:
            return await client.get(url)

    async def test_connects_to_the_resolved_address(self):
        with resolves_to("127.0.0.1"):
            response = await self.get(f"http://agent.example:{self.port}/")
        self.assertEqual(response.status_code, 200)

    async def test_blocks_hostname_that_resolves_to_metadata_at_connect_time(self):
        with resolves_to("169.254.169.254"), self.assertRaises(httpx.ConnectError) as ctx:
            await self.get("http://rebind.attacker.example/")
        self.assertIn("not allowed", str(ctx.exception))

    async def test_dns_answer_that_changes_after_the_check_is_blocked(self):
        with resolves_to("127.0.0.1", "169.254.169.254"):
            await validate_proxy_target(f"http://rebind.attacker.example:{self.port}/")
            with self.assertRaises(httpx.ConnectError) as ctx:
                await self.get(f"http://rebind.attacker.example:{self.port}/")
        self.assertIn("metadata/link-local", str(ctx.exception))

    async def test_fails_closed_when_the_host_does_not_resolve(self):
        with unresolvable(), self.assertRaises(httpx.ConnectError):
            await self.get("http://missing.example/")


if __name__ == "__main__":
    unittest.main()
