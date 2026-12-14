/* Copyright 2025. McKinsey & Company */

package storage

import (
	"context"
	"errors"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
)

var (
	ErrNotFound        = errors.New("not found")
	ErrConflict        = errors.New("conflict: resource version mismatch")
	ErrAlreadyExists   = errors.New("already exists")
	ErrInvalidRequest  = errors.New("invalid request")
	ErrResourceExpired = errors.New("resource version too old")
	// ErrWriteLockTimeout means a write gave up waiting for a row lock and changed nothing.
	ErrWriteLockTimeout = errors.New("write timed out waiting for a lock")
)

type ListOptions struct {
	LabelSelector        string
	FieldSelector        string
	Limit                int64
	Continue             string
	ResourceVersion      string
	ResourceVersionMatch metav1.ResourceVersionMatch
}

type WatchOptions struct {
	LabelSelector   string
	FieldSelector   string
	ResourceVersion string
	// SendInitialEvents marks a WatchList request (KEP-3157): the initial state
	// is streamed first and the bookmark that closes it carries the
	// initial-events-end annotation. Ordinary watches never get that annotation.
	SendInitialEvents bool
	// AllowWatchBookmarks is the client's opt-in to BOOKMARK events. Without it
	// no bookmark is sent, matching the kube-apiserver watch cache.
	AllowWatchBookmarks bool
}

type Backend interface {
	Create(ctx context.Context, kind, namespace, name string, obj runtime.Object) error
	Get(ctx context.Context, kind, namespace, name string) (runtime.Object, error)
	// List returns matching objects, a continue token for pagination, and the
	// list resourceVersion. The list RV is the store head revision (not the max
	// item RV), so a watch resuming from it is always at or above the purge floor.
	List(ctx context.Context, kind, namespace string, opts ListOptions) ([]runtime.Object, string, int64, error)
	Update(ctx context.Context, kind, namespace, name string, obj runtime.Object) error
	UpdateStatus(ctx context.Context, kind, namespace, name string, obj runtime.Object) error
	Delete(ctx context.Context, kind, namespace, name string) error
	Watch(ctx context.Context, kind, namespace string, opts WatchOptions) (watch.Interface, error)
	GetResourceVersion(ctx context.Context, kind, namespace, name string) (int64, error)
	RequireResourceVersion(ctx context.Context, minRV uint64) error
	Close() error
}

type TypeConverter interface {
	NewObject(kind string) runtime.Object
	NewListObject(kind string) runtime.Object
	Encode(obj runtime.Object) ([]byte, error)
	Decode(kind string, data []byte) (runtime.Object, error)
	APIVersion(kind string) string
}
