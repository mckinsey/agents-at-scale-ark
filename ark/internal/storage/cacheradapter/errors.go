/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"errors"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apiserver/pkg/storage"

	arkstorage "mckinsey.com/ark/internal/storage"
)

const tooLargeResourceVersionRetrySeconds = 1

func mapError(err error) error {
	var tooLarge *arkstorage.TooLargeResourceVersionError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, arkstorage.ErrInvalidRequest):
		return apierrors.NewBadRequest(err.Error())
	case errors.As(err, &tooLarge):
		return storage.NewTooLargeResourceVersionError(tooLarge.Requested, uint64(max(tooLarge.Current, 0)), tooLargeResourceVersionRetrySeconds)
	case errors.Is(err, arkstorage.ErrResourceExpired):
		return apierrors.NewResourceExpired(err.Error())
	default:
		return err
	}
}
