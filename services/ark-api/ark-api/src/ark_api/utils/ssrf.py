"""SSRF guard for URLs ark-api fetches on a caller's behalf.

Mirrors the Go `modelurl` policy: reject dangerous schemes and literal
metadata/private IP addresses, while permitting loopback. A hostname may resolve
to a private cluster IP (in-cluster A2A and MCP servers), but never to the cloud
metadata / link-local range. `guarded_transport` enforces this on the connection
itself: it resolves the host once, checks every address, and connects to a
checked address, so a DNS answer that changes between the check and the connect
cannot reach the metadata service.
"""
import asyncio
import ipaddress
import socket
from urllib.parse import urlparse

import httpcore
import httpx

_BLOCKED_SCHEMES = {"file", "data", "javascript", "ftp"}
_AWS_IPV6_METADATA = ipaddress.ip_address("fd00:ec2::254")


class BlockedURLError(ValueError):
    """Raised when a URL is not allowed by the SSRF policy."""


def _is_metadata(ip: ipaddress._BaseAddress) -> bool:
    return ip.is_link_local or ip == _AWS_IPV6_METADATA


def _check_literal_ip(ip: ipaddress._BaseAddress, host: str) -> None:
    if ip.is_loopback:
        return
    if _is_metadata(ip):
        raise BlockedURLError(f"metadata/link-local address is not allowed: {host}")
    if ip.is_private:
        raise BlockedURLError(f"private address is not allowed: {host}")


async def resolve_allowed_addresses(host: str, port: int) -> list[str]:
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as e:
        raise BlockedURLError(f"cannot resolve host {host}: {e}") from e

    addresses: list[str] = []
    for info in infos:
        address = str(info[4][0])
        ip = ipaddress.ip_address(address.split("%", 1)[0])
        if _is_metadata(ip):
            raise BlockedURLError(f"host {host} resolves to a metadata/link-local address: {address}")
        if address not in addresses:
            addresses.append(address)
    if not addresses:
        raise BlockedURLError(f"host {host} has no addresses")
    return addresses


def _default_port(scheme: str) -> int:
    return 443 if scheme == "https" else 80


async def validate_proxy_target(url: str) -> None:
    parsed = urlparse(url)

    if parsed.scheme == "":
        raise BlockedURLError("URL must include a scheme")
    if parsed.scheme in _BLOCKED_SCHEMES:
        raise BlockedURLError(f"unsupported scheme {parsed.scheme}://")

    host = parsed.hostname
    if not host:
        raise BlockedURLError("URL must include a host")

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        await resolve_allowed_addresses(host, parsed.port or _default_port(parsed.scheme))
        return

    _check_literal_ip(ip, host)


class _GuardedNetworkBackend(httpcore.AsyncNetworkBackend):
    def __init__(self, inner: httpcore.AsyncNetworkBackend):
        self._inner = inner

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        try:
            try:
                _check_literal_ip(ipaddress.ip_address(host), host)
                addresses = [host]
            except ValueError:
                addresses = await resolve_allowed_addresses(host, port)
        except BlockedURLError as e:
            raise httpcore.ConnectError(f"target address not allowed: {e}") from e

        last_error: Exception = httpcore.ConnectError(f"cannot connect to {host}")
        for address in addresses:
            try:
                return await self._inner.connect_tcp(
                    address, port, timeout=timeout, local_address=local_address, socket_options=socket_options
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as e:
                last_error = e
        raise last_error

    async def connect_unix_socket(self, path, timeout=None, socket_options=None):
        raise httpcore.ConnectError("unix sockets are not allowed")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


def guarded_transport() -> httpx.AsyncHTTPTransport:
    transport = httpx.AsyncHTTPTransport()
    pool = transport._pool
    pool._network_backend = _GuardedNetworkBackend(pool._network_backend)
    return transport
