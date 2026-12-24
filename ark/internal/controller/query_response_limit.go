package controller

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

const maxStoredResponseBytes = 512 * 1024

func fitResponseToStatusLimit(response *arkv1alpha1.Response, limit int) (int, bool) {
	if response == nil {
		return 0, false
	}
	contentSize := len(response.Content)
	if contentSize+len(response.Raw) <= limit {
		return contentSize, false
	}

	kept := truncateUTF8(response.Content, limit/2)
	note := fmt.Sprintf("\n\n[Response truncated: only the first %d of %d bytes were stored on the Query.]", len(kept), contentSize)
	response.Content = kept + note
	raw, err := json.Marshal([]map[string]string{{"role": "assistant", "content": response.Content}})
	if err != nil {
		raw = []byte("[]")
	}
	response.Raw = string(raw)
	return contentSize, true
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func isStatusTooLargeErr(err error) bool {
	if err == nil {
		return false
	}
	return apierrors.IsRequestEntityTooLargeError(err) || strings.Contains(err.Error(), "request is too large")
}
