package completions

import (
	"net"
	"net/http"
	"time"

	"mckinsey.com/ark/internal/common"
	"mckinsey.com/ark/internal/modelurl"
)

func newModelTransport() *http.Transport {
	transport := common.NewSharedTransport()
	transport.DialContext = (&net.Dialer{
		Timeout:   30 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   modelurl.DialControlMetadataOnly,
	}).DialContext
	return transport
}
