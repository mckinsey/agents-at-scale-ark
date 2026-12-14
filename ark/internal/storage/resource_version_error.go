/* Copyright 2025. McKinsey & Company */

package storage

import (
	"errors"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	k8sstorage "k8s.io/apiserver/pkg/storage"
)

const tooLargeResourceVersionRetrySeconds = 1

func ResourceVersionAPIError(err error) error {
	var tooLarge *TooLargeResourceVersionError
	switch {
	case errors.Is(err, ErrInvalidRequest):
		return apierrors.NewBadRequest(err.Error())
	case errors.As(err, &tooLarge):
		return k8sstorage.NewTooLargeResourceVersionError(tooLarge.Requested, uint64(max(tooLarge.Current, 0)), tooLargeResourceVersionRetrySeconds)
	case errors.Is(err, ErrResourceExpired):
		return apierrors.NewResourceExpired(err.Error())
	default:
		return nil
	}
}
