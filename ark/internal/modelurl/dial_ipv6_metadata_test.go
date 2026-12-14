package modelurl

import "testing"

func TestDialControlBlocksAWSIPv6Metadata(t *testing.T) {
	for name, control := range map[string]func(string, string) error{
		"DialControl":             func(n, a string) error { return DialControl(n, a, nil) },
		"DialControlMetadataOnly": func(n, a string) error { return DialControlMetadataOnly(n, a, nil) },
	} {
		if err := control("tcp6", "[fd00:ec2::254]:80"); err == nil {
			t.Errorf("%s allowed the AWS IPv6 metadata address", name)
		}
		if err := control("tcp6", "[fd00:ec2::1]:80"); err != nil {
			t.Errorf("%s blocked a non-metadata ULA address: %v", name, err)
		}
	}
}
