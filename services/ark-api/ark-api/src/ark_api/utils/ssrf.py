"""SSRF guard for server-side-fetched URLs.

Mirrors the Go `modelurl.ValidateServiceURL` policy: reject dangerous schemes
and literal metadata/private IP addresses, while permitting hostnames (resolved
at connect time) and loopback, which cluster services and local development use.
"""
import ipaddress
from urllib.parse import urlparse

_BLOCKED_SCHEMES = {"file", "data", "javascript", "ftp"}


class BlockedURLError(ValueError):
    """Raised when a URL is not allowed by the SSRF policy."""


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
        return

    if ip.is_loopback:
        return
    if ip.is_link_local:
        raise BlockedURLError(f"metadata/link-local address is not allowed: {host}")
    if ip.is_private:
        raise BlockedURLError(f"private address is not allowed: {host}")
