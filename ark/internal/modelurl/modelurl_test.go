package modelurl

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateReportsRule(t *testing.T) {
	tests := []struct {
		name       string
		url        string
		whitelist  string
		privateIPs string
		rule       Rule
		message    string
	}{
		{"file scheme", "file:///etc/passwd", "", "", RuleScheme, "invalid URL format: unsupported scheme file://"},
		{"missing scheme", "api.openai.com/v1", "", "", RuleScheme, "invalid URL format: missing scheme"},
		{"missing hostname", "https:///v1", "", "", RuleHostname, "URL must contain a hostname"},
		{"plain HTTP to an external host", "http://api.openai.com/v1", "", "", RuleHTTPS, "all URLs must use HTTPS; got http://"},
		{"plain HTTP to loopback", "http://127.0.0.1:1", "", "", RuleHTTPS, "all URLs must use HTTPS; got http://"},
		{"loopback", "https://127.0.0.1/v1", "", "", RuleLoopback, "loopback IP addresses are not allowed: 127.0.0.1"},
		{"IPv6 loopback", "https://[::1]/v1", "", "", RuleLoopback, "loopback IP addresses are not allowed: ::1"},
		{"loopback inside an allowed range", "https://127.0.0.1/v1", "", "127.0.0.0/8", RuleLoopback, "loopback IP addresses are not allowed: 127.0.0.1"},
		{"metadata address", "https://169.254.169.254/latest", "", "169.254.0.0/16", RuleLinkLocal, "metadata service IP range is not allowed: 169.254.169.254"},
		{"private address", "https://10.0.0.1/v1", "", "", RulePrivateIP, "private IP addresses are not allowed: 10.0.0.1 (use ALLOWED_PRIVATE_IP_RANGES to allow specific ranges)"},
		{"private address outside the allowed range", "https://10.0.0.1/v1", "", "192.168.0.0/16", RulePrivateIP, "private IP addresses are not allowed: 10.0.0.1 (use ALLOWED_PRIVATE_IP_RANGES to allow specific ranges)"},
		{"host outside the allowlist", "https://models.example.org/v1", "api.openai.com\n# comment\napi.anthropic.com", "", RuleDomain, "domain not in whitelist: models.example.org (allowed domains: api.openai.com, api.anthropic.com)"},
		{"plain HTTP to a cluster.local host outside svc", "http://models.cluster.local/v1", "", "", RuleHTTPS, "all URLs must use HTTPS; got http://"},
		{"plain HTTP to a host ending in svc.cluster.local without a label boundary", "http://evilsvc.cluster.local/v1", "", "", RuleHTTPS, "all URLs must use HTTPS; got http://"},
		{"host sharing an allowlisted suffix without a label boundary", "https://evilexample.com/v1", "example.com", "", RuleDomain, "domain not in whitelist: evilexample.com (allowed domains: example.com)"},
		{"host sharing a wildcard suffix without a label boundary", "https://evilprod.example.com/v1", "*.prod.example.com", "", RuleDomain, "domain not in whitelist: evilprod.example.com (allowed domains: *.prod.example.com)"},
		{"loopback over HTTPS with a port", "https://127.0.0.1:1", "", "", RuleLoopback, "loopback IP addresses are not allowed: 127.0.0.1"},
		{"private address behind userinfo", "https://api.openai.com@10.0.0.1/v1", "", "", RulePrivateIP, "private IP addresses are not allowed: 10.0.0.1 (use ALLOWED_PRIVATE_IP_RANGES to allow specific ranges)"},
		{"IPv4-mapped loopback", "https://[::ffff:127.0.0.1]/v1", "", "", RuleLoopback, "loopback IP addresses are not allowed: 127.0.0.1"},
		{"cluster service outside the allowlist", "http://mock-llm.default.svc.cluster.local/v1", "api.openai.com", "", RuleDomain, "domain not in whitelist: mock-llm.default.svc.cluster.local (allowed domains: api.openai.com)"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv(WhitelistedDomainsEnv, tt.whitelist)
			t.Setenv(AllowedPrivateIPRangeEnv, tt.privateIPs)

			err := Validate(tt.url)
			if err == nil {
				t.Fatalf("Validate(%q) = nil, want an error", tt.url)
			}
			rule, ok := RuleOf(err)
			if !ok {
				t.Fatalf("RuleOf(%v) found no rule", err)
			}
			if rule != tt.rule {
				t.Errorf("rule = %q, want %q", rule, tt.rule)
			}
			if err.Error() != tt.message {
				t.Errorf("message = %q, want %q", err.Error(), tt.message)
			}
		})
	}
}

func TestValidateRejectsUnparseableURL(t *testing.T) {
	err := Validate("https://exa mple.com/v1")
	rule, ok := RuleOf(err)
	if !ok || rule != RuleInvalidURL {
		t.Fatalf("RuleOf(%v) = %q, %v; want %q", err, rule, ok, RuleInvalidURL)
	}
	if !strings.HasPrefix(err.Error(), "invalid URL format: ") {
		t.Errorf("message = %q, want prefix %q", err.Error(), "invalid URL format: ")
	}
}

func TestValidateAccepts(t *testing.T) {
	tests := []struct {
		name       string
		url        string
		whitelist  string
		privateIPs string
	}{
		{"public HTTPS host", "https://api.openai.com/v1", "", ""},
		{"plain HTTP to a cluster service", "http://mock-llm.default.svc.cluster.local/v1", "", ""},
		{"host in the allowlist", "https://my-resource.openai.azure.com/openai", "openai.azure.com", ""},
		{"private address inside the allowed range", "https://10.100.50.10/v1", "", "10.100.50.0/24"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Setenv(WhitelistedDomainsEnv, tt.whitelist)
			t.Setenv(AllowedPrivateIPRangeEnv, tt.privateIPs)

			if err := Validate(tt.url); err != nil {
				t.Fatalf("Validate(%q) = %v, want nil", tt.url, err)
			}
		})
	}
}

func TestConfiguredAllowlistsCountsEntries(t *testing.T) {
	t.Setenv(WhitelistedDomainsEnv, "# providers\napi.openai.com\n\napi.anthropic.com\n")
	t.Setenv(AllowedPrivateIPRangeEnv, "10.0.0.0/8\nnot-a-cidr\n# comment")
	domains, ranges := ConfiguredAllowlists()
	if domains != 2 || ranges != 1 {
		t.Fatalf("ConfiguredAllowlists() = %d, %d; want 2, 1", domains, ranges)
	}
	t.Setenv(WhitelistedDomainsEnv, "")
	t.Setenv(AllowedPrivateIPRangeEnv, "")
	if domains, ranges := ConfiguredAllowlists(); domains != 0 || ranges != 0 {
		t.Fatalf("ConfiguredAllowlists() = %d, %d; want 0, 0", domains, ranges)
	}
}

func TestRuleOfIgnoresOtherErrors(t *testing.T) {
	if _, ok := RuleOf(errors.New("other")); ok {
		t.Fatal("RuleOf reported a rule for an unrelated error")
	}
	if _, ok := RuleOf(nil); ok {
		t.Fatal("RuleOf reported a rule for nil")
	}
}

func TestErrorUnwrapsCause(t *testing.T) {
	err := Validate("https://exa mple.com/v1")
	if errors.Unwrap(errors.Unwrap(err)) == nil {
		t.Fatalf("expected the parse error to stay reachable through %v", err)
	}
}

func TestIsWhitelistedDomain(t *testing.T) {
	whitelist := []string{"api.openai.com", "openai.azure.com", "amazonaws.com"}

	tests := []struct {
		name     string
		hostname string
		want     bool
	}{
		{"Exact match", "api.openai.com", true},
		{"Subdomain", "my.openai.azure.com", true},
		{"AWS subdomain bedrock", "bedrock-runtime.us-east-1.amazonaws.com", true},
		{"Not in list", "evil.com", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := isWhitelistedDomain(tt.hostname, whitelist)
			if got != tt.want {
				t.Errorf("isWhitelistedDomain(%s) = %v, want %v", tt.hostname, got, tt.want)
			}
		})
	}
}

func TestMatchDomainPattern(t *testing.T) {
	tests := []struct {
		name     string
		hostname string
		pattern  string
		want     bool
	}{
		{"Wildcard prefix match", "llm.prod.example.com", "*.prod.example.com", true},
		{"Wildcard base match", "prod.example.com", "*.prod.example.com", true},
		{"Wildcard no match", "dev.example.com", "*.prod.example.com", false},
		{"Exact match", "api.openai.com", "api.openai.com", true},
		{"Subdomain match", "sub.example.com", "example.com", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := matchDomainPattern(tt.hostname, tt.pattern)
			if got != tt.want {
				t.Errorf("matchDomainPattern(%s, %s) = %v, want %v", tt.hostname, tt.pattern, got, tt.want)
			}
		})
	}
}

func TestMatchWildcard(t *testing.T) {
	tests := []struct {
		name     string
		hostname string
		pattern  string
		want     bool
	}{
		{"pattern without wildcard matches exactly", "api.openai.com", "api.openai.com", true},
		{"pattern without wildcard rejects subdomain", "evil.api.openai.com", "api.openai.com", false},
		{"embedded wildcard matches", "api-eu.example.com", "api-*.example.com", true},
		{"embedded wildcard rejects wrong prefix", "web-eu.example.com", "api-*.example.com", false},
		{"embedded wildcard rejects wrong suffix", "api-eu.evil.com", "api-*.example.com", false},
		{"embedded wildcard rejects suffix appended to another domain", "api-eu.example.com.evil.com", "api-*.example.com", false},
		{"leading wildcard matches", "eu-prod.example.com", "*-prod.example.com", true},
		{"multiple wildcards never match", "api.eu.example.com", "api.*.*.example.com", false},
		{"overlapping prefix and suffix require distinct spans", "example.com", "example.com*example.com", false},
		{"wildcard spans label separators", "api-eu.internal.example.com", "api-*.example.com", true},
		{"bare wildcard matches any hostname", "evil.com", "*", true},
		{"trailing wildcard matches any parent domain", "api.example.com.evil.com", "api.example.*", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := matchWildcard(tt.hostname, tt.pattern)
			if got != tt.want {
				t.Errorf("matchWildcard(%s, %s) = %v, want %v", tt.hostname, tt.pattern, got, tt.want)
			}
		})
	}
}

func TestMatchDomainPatternDispatchesEmbeddedWildcard(t *testing.T) {
	tests := []struct {
		name     string
		hostname string
		pattern  string
		want     bool
	}{
		{"embedded wildcard match", "api-eu.example.com", "api-*.example.com", true},
		{"embedded wildcard no match", "api-eu.evil.com", "api-*.example.com", false},
		{"uppercase pattern is lowered before matching", "api-eu.example.com", "API-*.EXAMPLE.COM", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := matchDomainPattern(tt.hostname, tt.pattern)
			if got != tt.want {
				t.Errorf("matchDomainPattern(%s, %s) = %v, want %v", tt.hostname, tt.pattern, got, tt.want)
			}
		})
	}
}

func TestValidateToolURL(t *testing.T) {
	allowed := []string{
		"https://api.example.com/v1",
		"http://api.example.com/v1",
		"http://ssrf-canary.ark-system.svc.cluster.local:5678/",
		"http://mock-weather-api/v1/forecast?latitude=1&longitude=2",
	}
	for _, u := range allowed {
		if err := ValidateToolURL(u); err != nil {
			t.Errorf("ValidateToolURL(%q) = %v, want nil", u, err)
		}
	}

	rejected := []struct {
		url  string
		rule Rule
	}{
		{"file:///etc/passwd", RuleScheme},
		{"api.example.com/v1", RuleScheme},
		{"https:///v1", RuleHostname},
		{"http://127.0.0.1/", RuleLoopback},
		{"http://[::1]/", RuleLoopback},
		{"http://169.254.169.254/latest/meta-data/", RuleLinkLocal},
		{"http://10.0.0.1/", RulePrivateIP},
		{"http://192.168.1.1/", RulePrivateIP},
		{"https://api.example.com@10.0.0.1/v1", RulePrivateIP},
	}
	for _, tt := range rejected {
		err := ValidateToolURL(tt.url)
		if err == nil {
			t.Errorf("ValidateToolURL(%q) = nil, want error", tt.url)
			continue
		}
		if rule, ok := RuleOf(err); !ok || rule != tt.rule {
			t.Errorf("ValidateToolURL(%q) rule = %q, want %q", tt.url, rule, tt.rule)
		}
	}
}

func TestDialControl(t *testing.T) {
	allowed := []string{
		"93.184.216.34:443", // public
		"10.96.0.1:443",     // cluster service IP (private, must stay reachable)
		"172.17.0.5:8080",   // cluster pod IP
	}
	for _, addr := range allowed {
		if err := DialControl("tcp", addr, nil); err != nil {
			t.Errorf("DialControl(%q) = %v, want nil", addr, err)
		}
	}

	rejected := []struct {
		addr string
		rule Rule
	}{
		{"127.0.0.1:80", RuleLoopback},
		{"[::1]:80", RuleLoopback},
		{"169.254.169.254:80", RuleLinkLocal},
	}
	for _, tt := range rejected {
		err := DialControl("tcp", tt.addr, nil)
		if err == nil {
			t.Errorf("DialControl(%q) = nil, want error", tt.addr)
			continue
		}
		if rule, ok := RuleOf(err); !ok || rule != tt.rule {
			t.Errorf("DialControl(%q) rule = %q, want %q", tt.addr, rule, tt.rule)
		}
	}
}

func TestDialControlMetadataOnly(t *testing.T) {
	// Permits loopback (A2A/MCP dial localhost in dev and tests) but still
	// blocks the metadata/link-local range.
	allowed := []string{
		"93.184.216.34:443",
		"10.96.0.1:443",
		"127.0.0.1:80",
		"[::1]:80",
	}
	for _, addr := range allowed {
		if err := DialControlMetadataOnly("tcp", addr, nil); err != nil {
			t.Errorf("DialControlMetadataOnly(%q) = %v, want nil", addr, err)
		}
	}

	err := DialControlMetadataOnly("tcp", "169.254.169.254:80", nil)
	if rule, ok := RuleOf(err); !ok || rule != RuleLinkLocal {
		t.Errorf("DialControlMetadataOnly(metadata) rule = %q, want %q", rule, RuleLinkLocal)
	}
}

func TestValidateServiceURL(t *testing.T) {
	// Unlike ValidateToolURL, service addresses (A2AServer/MCPServer/
	// ExecutionEngine) permit loopback, since they are legitimately served on
	// localhost in development and tests.
	allowed := []string{
		"https://api.example.com/mcp",
		"http://mcp.default.svc.cluster.local:8000/mcp",
		"http://localhost:8000/mcp",
		"http://127.0.0.1:54099/mcp",
		"http://[::1]:8000/mcp",
		"http://127.0.0.1.nip.io:8080/api/v1/proxy/a2a/simple-agent",
	}
	for _, u := range allowed {
		if err := ValidateServiceURL(u); err != nil {
			t.Errorf("ValidateServiceURL(%q) = %v, want nil", u, err)
		}
	}

	rejected := []struct {
		url  string
		rule Rule
	}{
		{"file:///etc/passwd", RuleScheme},
		{"mcp.example.com/mcp", RuleScheme},
		{"http://169.254.169.254/latest/meta-data/", RuleLinkLocal},
		{"http://10.0.0.1/mcp", RulePrivateIP},
		{"http://192.168.1.1/mcp", RulePrivateIP},
	}
	for _, tt := range rejected {
		err := ValidateServiceURL(tt.url)
		if err == nil {
			t.Errorf("ValidateServiceURL(%q) = nil, want error", tt.url)
			continue
		}
		if rule, ok := RuleOf(err); !ok || rule != tt.rule {
			t.Errorf("ValidateServiceURL(%q) rule = %q, want %q", tt.url, rule, tt.rule)
		}
	}
}
