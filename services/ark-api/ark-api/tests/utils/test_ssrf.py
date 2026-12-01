import pytest

from ark_api.utils.ssrf import BlockedURLError, validate_proxy_target


class TestValidateProxyTarget:
    """Tests for the proxy SSRF guard."""

    @pytest.mark.parametrize("url", [
        "https://api.example.com/mcp",
        "http://a2a.default.svc.cluster.local:8080/",
        "http://localhost:8000/mcp",
        "http://127.0.0.1:9000/",
        "http://127.0.0.1.nip.io:8080/api/v1/proxy/a2a/simple-agent",
    ])
    def test_allows_hostnames_and_loopback(self, url):
        validate_proxy_target(url)

    @pytest.mark.parametrize("url", [
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/",
        "http://192.168.1.5/",
        "file:///etc/passwd",
        "ftp://example.com/",
        "no-scheme.example.com/path",
    ])
    def test_blocks_metadata_private_and_bad_schemes(self, url):
        with pytest.raises(BlockedURLError):
            validate_proxy_target(url)
