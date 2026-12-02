"""SSRF guard for server-side-fetched URLs.

Mirrors the Go `modelurl` policy: reject dangerous schemes and literal
metadata/private IP addresses, while permitting loopback, which cluster
services and local development use. For hostnames, resolve them and reject any
that point at the metadata/link-local range, matching the resolved-IP dial
guard the Go clients apply (closing the DNS-rebinding case).
"""
import ipaddress
import socket
from urllib.parse import urlparse

_BLOCKED_SCHEMES = {"file", "data", "javascript", "ftp"}


class BlockedURLError(ValueError):
    """Raised when a URL is not allowed by the SSRF policy."""


def _check_literal_ip(ip: ipaddress._BaseAddress, host: str) -> None:
    if ip.is_loopback:
        return
    if ip.is_link_local:
        raise BlockedURLError(f"metadata/link-local address is not allowed: {host}")
    if ip.is_private:
        raise BlockedURLError(f"private address is not allowed: {host}")


def _check_resolved_host(host: str) -> None:
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        return
    for info in infos:
        addr = info[4][0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            continue
        if ip.is_link_local:
            raise BlockedURLError(
                f"host {host} resolves to a metadata/link-local address: {addr}"
            )


def validate_proxy_target(url: str) -> None:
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
        _check_resolved_host(host)
        return

    _check_literal_ip(ip, host)
