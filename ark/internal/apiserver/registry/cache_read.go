/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"errors"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metainternalversion "k8s.io/apimachinery/pkg/apis/meta/internalversion"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	k8sstorage "k8s.io/apiserver/pkg/storage"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
	"mckinsey.com/ark/internal/storage/cacheradapter"
)

type ReadCache interface {
	Ready() error
	Get(ctx context.Context, key string, opts k8sstorage.GetOptions, out runtime.Object) error
	GetList(ctx context.Context, key string, opts k8sstorage.ListOptions, out runtime.Object) error
	Watch(ctx context.Context, key string, opts k8sstorage.ListOptions) (watch.Interface, error)
}

func (s *GenericStorage) WithCache(c ReadCache) *GenericStorage {
	s.cache = c
	return s
}

func (s *GenericStorage) cacheKey(namespace, name string) string {
	key := "/" + s.config.Resource
	if namespace != "" {
		key += "/" + namespace
	}
	if name != "" {
		key += "/" + name
	}
	return key
}

func cacheableFieldSelector(sel fields.Selector) bool {
	if sel == nil || sel.Empty() {
		return true
	}
	for _, req := range sel.Requirements() {
		if req.Field != "metadata.name" && req.Field != "metadata.namespace" {
			return false
		}
	}
	return true
}

func cacheError(err error) error {
	var status apierrors.APIStatus
	if errors.As(err, &status) {
		return err
	}
	return apierrors.NewInternalError(err)
}

func (s *GenericStorage) getFromCache(ctx context.Context, name string, options *metav1.GetOptions) (runtime.Object, error) {
	start := time.Now()
	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	opts := k8sstorage.GetOptions{}
	if options != nil {
		opts.ResourceVersion = options.ResourceVersion
	}
	out := s.config.NewFunc()
	if err := s.cache.Get(sctx, s.cacheKey(s.config.namespace(ctx), name), opts, out); err != nil {
		metrics.RecordStorageOperation("get", s.config.Kind, "error")
		metrics.RecordStorageLatency("get", s.config.Kind, start)
		if k8sstorage.IsNotFound(err) {
			return nil, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}, name)
		}
		return nil, cacheError(err)
	}
	metrics.RecordStorageOperation("get", s.config.Kind, "success")
	metrics.RecordStorageLatency("get", s.config.Kind, start)
	return out, nil
}

func cachePredicate(options *metainternalversion.ListOptions) k8sstorage.SelectionPredicate {
	pred := k8sstorage.SelectionPredicate{
		Label:    labels.Everything(),
		Field:    fields.Everything(),
		GetAttrs: cacheradapter.GetAttrs,
	}
	if options == nil {
		return pred
	}
	if options.LabelSelector != nil {
		pred.Label = options.LabelSelector
	}
	if options.FieldSelector != nil {
		pred.Field = options.FieldSelector
	}
	pred.AllowWatchBookmarks = options.AllowWatchBookmarks
	return pred
}

func (s *GenericStorage) listFromCache(ctx context.Context, options *metainternalversion.ListOptions) (runtime.Object, error) {
	start := time.Now()
	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	opts := k8sstorage.ListOptions{Recursive: true, Predicate: cachePredicate(options)}
	if options != nil {
		opts.ResourceVersion = options.ResourceVersion
		opts.ResourceVersionMatch = options.ResourceVersionMatch
	}
	list := s.config.NewListFunc()
	if err := s.cache.GetList(sctx, s.cacheKey(s.config.namespace(ctx), ""), opts, list); err != nil {
		metrics.RecordStorageOperation("list", s.config.Kind, "error")
		metrics.RecordStorageLatency("list", s.config.Kind, start)
		return nil, cacheError(err)
	}
	metrics.RecordStorageOperation("list", s.config.Kind, "success")
	metrics.RecordStorageLatency("list", s.config.Kind, start)
	return list, nil
}

func (s *GenericStorage) watchFromCache(ctx context.Context, options *metainternalversion.ListOptions) (watch.Interface, error) {
	opts := k8sstorage.ListOptions{Recursive: true, Predicate: cachePredicate(options)}
	if options != nil {
		opts.ResourceVersion = options.ResourceVersion
		opts.ProgressNotify = options.AllowWatchBookmarks
		opts.SendInitialEvents = options.SendInitialEvents
	}
	w, err := s.cache.Watch(ctx, s.cacheKey(s.config.namespace(ctx), ""), opts)
	if err != nil {
		return nil, cacheError(err)
	}
	return w, nil
}

func (s *GenericStorage) useCache(options *metainternalversion.ListOptions) bool {
	if s.cache == nil || s.cache.Ready() != nil {
		return false
	}
	if options == nil {
		return true
	}
	if options.Limit > 0 || options.Continue != "" {
		return false
	}
	// The k8s cacher rejects WatchList (it requires etcd's RequestWatchProgress, which a
	// Postgres backend never reports), so those requests go to the backend watch.
	if options.SendInitialEvents != nil && *options.SendInitialEvents {
		return false
	}
	return cacheableFieldSelector(options.FieldSelector)
}
