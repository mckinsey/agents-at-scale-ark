/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"context"
	"errors"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/apiserver/pkg/storage"
	"k8s.io/apiserver/pkg/storage/cacher"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

var errCacheNotReady = errors.New("watch cache is not ready")

type CachedStore struct {
	cacher    *cacher.Cacher
	delegator *cacher.CacheDelegator
}

func NewCachedStore(a *Adapter, resource string, codec runtime.Codec, window time.Duration) (*CachedStore, error) {
	prefix := "/" + resource
	c, err := cacher.NewCacherFromConfig(cacher.Config{
		Storage:             a,
		Versioner:           a.versioner,
		GroupResource:       schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: resource},
		EventsHistoryWindow: window,
		ResourcePrefix:      prefix,
		KeyFunc:             a.keyFunc(prefix),
		GetAttrsFunc:        GetAttrs,
		NewFunc:             a.newFunc,
		NewListFunc:         a.newListFunc,
		Codec:               codec,
	})
	if err != nil {
		return nil, err
	}
	return &CachedStore{cacher: c, delegator: cacher.NewCacheDelegator(c, a)}, nil
}

func (a *Adapter) keyFunc(prefix string) func(runtime.Object) (string, error) {
	return func(obj runtime.Object) (string, error) {
		accessor, err := meta.Accessor(obj)
		if err != nil {
			return "", err
		}
		if a.namespaced {
			return prefix + "/" + accessor.GetNamespace() + "/" + accessor.GetName(), nil
		}
		return prefix + "/" + accessor.GetName(), nil
	}
}

func (s *CachedStore) Get(ctx context.Context, key string, opts storage.GetOptions, out runtime.Object) error {
	return s.delegator.Get(ctx, key, opts, out)
}

func (s *CachedStore) GetList(ctx context.Context, key string, opts storage.ListOptions, out runtime.Object) error {
	return s.delegator.GetList(ctx, key, opts, out)
}

func (s *CachedStore) Watch(ctx context.Context, key string, opts storage.ListOptions) (watch.Interface, error) {
	return s.delegator.Watch(ctx, key, opts)
}

func (s *CachedStore) Wait(ctx context.Context) error {
	return s.cacher.Wait(ctx)
}

func (s *CachedStore) Ready() error {
	if !s.cacher.Ready() {
		return errCacheNotReady
	}
	return nil
}

func (s *CachedStore) Stop() {
	s.delegator.Stop()
	s.cacher.Stop()
}
