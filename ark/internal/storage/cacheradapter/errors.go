/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	arkstorage "mckinsey.com/ark/internal/storage"
)

func mapError(err error) error {
	if err == nil {
		return nil
	}
	if apiErr := arkstorage.ResourceVersionAPIError(err); apiErr != nil {
		return apiErr
	}
	return err
}
