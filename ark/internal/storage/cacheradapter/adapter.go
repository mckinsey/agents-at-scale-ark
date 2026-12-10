/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"context"
	"errors"
	"reflect"
	"strings"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/apiserver/pkg/storage"

	arkstorage "mckinsey.com/ark/internal/storage"
)

var errWriteNotSupported = errors.New("writes are not supported through the cache adapter")

type Adapter struct {
	backend     arkstorage.Backend
	kind        string
	namespaced  bool
	newFunc     func() runtime.Object
	newListFunc func() runtime.Object
	versioner   storage.APIObjectVersioner
}

var _ storage.Interface = &Adapter{}

func New(backend arkstorage.Backend, kind string, namespaced bool, newFunc, newListFunc func() runtime.Object) *Adapter {
	return &Adapter{
		backend:     backend,
		kind:        kind,
		namespaced:  namespaced,
		newFunc:     newFunc,
		newListFunc: newListFunc,
	}
}

func (a *Adapter) Versioner() storage.Versioner { return a.versioner }

func (a *Adapter) parseKey(key string) (namespace, name string) {
	parts := strings.Split(strings.Trim(key, "/"), "/")
	if len(parts) > 0 {
		parts = parts[1:]
	}
	if a.namespaced {
		if len(parts) > 0 {
			namespace = parts[0]
		}
		if len(parts) > 1 {
			name = parts[1]
		}
		return namespace, name
	}
	if len(parts) > 0 {
		name = parts[0]
	}
	return "", name
}

func (a *Adapter) Create(context.Context, string, runtime.Object, runtime.Object, uint64) error {
	return errWriteNotSupported
}

func (a *Adapter) Delete(context.Context, string, runtime.Object, *storage.Preconditions, storage.ValidateObjectFunc, runtime.Object, storage.DeleteOptions) error {
	return errWriteNotSupported
}

func (a *Adapter) GuaranteedUpdate(context.Context, string, runtime.Object, bool, *storage.Preconditions, storage.UpdateFunc, runtime.Object) error {
	return errWriteNotSupported
}

func (a *Adapter) Get(ctx context.Context, key string, opts storage.GetOptions, objPtr runtime.Object) error {
	namespace, name := a.parseKey(key)
	obj, err := a.backend.Get(ctx, a.kind, namespace, name)
	if err != nil {
		if errors.Is(err, arkstorage.ErrNotFound) {
			if opts.IgnoreNotFound {
				reflect.ValueOf(objPtr).Elem().Set(reflect.Zero(reflect.ValueOf(objPtr).Elem().Type()))
				return nil
			}
			return storage.NewKeyNotFoundError(key, 0)
		}
		return mapError(err)
	}
	reflect.ValueOf(objPtr).Elem().Set(reflect.ValueOf(obj).Elem())
	return nil
}

func (a *Adapter) GetList(ctx context.Context, key string, opts storage.ListOptions, listObj runtime.Object) error {
	namespace, _ := a.parseKey(key)
	listOpts := arkstorage.ListOptions{
		Limit:                opts.Predicate.Limit,
		Continue:             opts.Predicate.Continue,
		ResourceVersion:      opts.ResourceVersion,
		ResourceVersionMatch: opts.ResourceVersionMatch,
	}
	if opts.Predicate.Label != nil {
		listOpts.LabelSelector = opts.Predicate.Label.String()
	}
	if opts.Predicate.Field != nil {
		listOpts.FieldSelector = opts.Predicate.Field.String()
	}
	objects, continueToken, listRV, err := a.backend.List(ctx, a.kind, namespace, listOpts)
	if err != nil {
		return mapError(err)
	}
	if err := meta.SetList(listObj, objects); err != nil {
		return err
	}
	return a.versioner.UpdateList(listObj, uint64(listRV), continueToken, nil)
}

func (a *Adapter) Watch(ctx context.Context, key string, opts storage.ListOptions) (watch.Interface, error) {
	namespace, _ := a.parseKey(key)
	sendInitial := opts.SendInitialEvents != nil && *opts.SendInitialEvents
	w, err := a.backend.Watch(ctx, a.kind, namespace, arkstorage.WatchOptions{
		ResourceVersion:     opts.ResourceVersion,
		SendInitialEvents:   sendInitial,
		AllowWatchBookmarks: opts.ProgressNotify || sendInitial,
	})
	if err != nil {
		return nil, mapError(err)
	}
	startRV, _ := a.versioner.ParseResourceVersion(opts.ResourceVersion)
	return newOrderGuard(w, a.kind, startRV, !sendInitial), nil
}

func (a *Adapter) GetCurrentResourceVersion(ctx context.Context) (uint64, error) {
	_, _, rv, err := a.backend.List(ctx, a.kind, "", arkstorage.ListOptions{Limit: 1})
	if err != nil {
		return 0, err
	}
	return uint64(rv), nil
}

func (a *Adapter) Stats(context.Context) (storage.Stats, error) { return storage.Stats{}, nil }

func (a *Adapter) ReadinessCheck() error { return nil }

func (a *Adapter) RequestWatchProgress(context.Context) error { return nil }

func (a *Adapter) EnableResourceSizeEstimation(storage.KeysFunc) error { return nil }

func (a *Adapter) CompactRevision() int64 { return 0 }
