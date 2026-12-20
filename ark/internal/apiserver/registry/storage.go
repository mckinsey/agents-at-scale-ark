/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/google/uuid"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metainternalversion "k8s.io/apimachinery/pkg/apis/meta/internalversion"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	genericrequest "k8s.io/apiserver/pkg/endpoints/request"
	"k8s.io/apiserver/pkg/registry/rest"
	"k8s.io/apiserver/pkg/storage/names"
	"k8s.io/apiserver/pkg/util/dryrun"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
	"mckinsey.com/ark/internal/storage"
)

const (
	columnTypeDate          = "date"
	defaultNamespace        = "default"
	maxGenerateNameAttempts = 100
	// Delete stamps deletionTimestamp using the resourceVersion from the read that preceded it,
	// and admission now runs inside that window — policy matching plus CEL, where the callback
	// used to be a no-op. Delete gets no server-side conflict retry the way patch does, so a
	// resource under active reconciliation would surface a 409 it never used to.
	maxDeleteConflictAttempts = 5
	deleteCollectionPageSize  = int64(10000)
)

const defaultStorageTimeout = 30 * time.Second

func (c ResourceConfig) storageContext(ctx context.Context) (context.Context, context.CancelFunc) {
	timeout := c.StorageTimeout
	if timeout <= 0 {
		timeout = defaultStorageTimeout
	}
	return context.WithTimeout(context.WithoutCancel(ctx), timeout)
}

type ResourceConfig struct {
	Kind           string
	Resource       string
	SingularName   string
	ClusterScoped  bool
	StorageTimeout time.Duration
	NewFunc        func() runtime.Object
	NewListFunc    func() runtime.Object
}

func (c ResourceConfig) namespace(ctx context.Context) string {
	if c.ClusterScoped {
		return ""
	}
	return getNamespace(ctx)
}

type GenericStorage struct {
	backend        storage.Backend
	converter      storage.TypeConverter
	config         ResourceConfig
	printerColumns *PrinterColumnRegistry
	cache          ReadCache
}

var (
	_ rest.Storage              = &GenericStorage{}
	_ rest.Getter               = &GenericStorage{}
	_ rest.Lister               = &GenericStorage{}
	_ rest.CreaterUpdater       = &GenericStorage{}
	_ rest.GracefulDeleter      = &GenericStorage{}
	_ rest.CollectionDeleter    = &GenericStorage{}
	_ rest.Watcher              = &GenericStorage{}
	_ rest.Scoper               = &GenericStorage{}
	_ rest.SingularNameProvider = &GenericStorage{}
)

func NewGenericStorage(backend storage.Backend, converter storage.TypeConverter, config ResourceConfig, printerColumns *PrinterColumnRegistry) *GenericStorage {
	return &GenericStorage{
		backend:        backend,
		converter:      converter,
		config:         config,
		printerColumns: printerColumns,
	}
}

func (s *GenericStorage) New() runtime.Object {
	return s.config.NewFunc()
}

func (s *GenericStorage) Destroy() {}

func (s *GenericStorage) NewList() runtime.Object {
	return s.config.NewListFunc()
}

func (s *GenericStorage) NamespaceScoped() bool {
	return !s.config.ClusterScoped
}

func (s *GenericStorage) GetSingularName() string {
	return s.config.SingularName
}

func (s *GenericStorage) Get(ctx context.Context, name string, options *metav1.GetOptions) (runtime.Object, error) {
	if s.cache != nil && s.cache.Ready() == nil {
		return s.getFromCache(ctx, name, options)
	}
	return getResource(ctx, s.backend, s.config, name, options, "get")
}

func getResource(ctx context.Context, backend storage.Backend, config ResourceConfig, name string, options *metav1.GetOptions, operation string) (runtime.Object, error) {
	start := time.Now()
	namespace := config.namespace(ctx)
	sctx, cancel := config.storageContext(ctx)
	defer cancel()
	if err := requireResourceVersion(sctx, backend, options); err != nil {
		outcome, apiErr := classifyStorageError(err, err)
		metrics.RecordStorageOperation(operation, config.Kind, outcome)
		metrics.RecordStorageLatency(operation, config.Kind, start)
		return nil, apiErr
	}
	obj, err := backend.Get(sctx, config.Kind, namespace, name)
	if err != nil {
		if !errors.Is(err, storage.ErrNotFound) {
			outcome, apiErr := classifyStorageError(err, fmt.Errorf("failed to get %s: %w", config.SingularName, err))
			metrics.RecordStorageOperation(operation, config.Kind, outcome)
			metrics.RecordStorageLatency(operation, config.Kind, start)
			return nil, apiErr
		}
		metrics.RecordStorageOperation(operation, config.Kind, "not_found")
		metrics.RecordStorageLatency(operation, config.Kind, start)
		return nil, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: config.Resource}, name)
	}
	metrics.RecordStorageOperation(operation, config.Kind, "success")
	metrics.RecordStorageLatency(operation, config.Kind, start)
	return obj, nil
}

func (s *GenericStorage) List(ctx context.Context, options *metainternalversion.ListOptions) (runtime.Object, error) {
	if s.useCache(options) {
		return s.listFromCache(ctx, options)
	}
	return s.listFromBackend(ctx, options)
}

func (s *GenericStorage) listFromBackend(ctx context.Context, options *metainternalversion.ListOptions) (runtime.Object, error) {
	start := time.Now()
	namespace := s.config.namespace(ctx)
	opts := storage.ListOptions{}
	if options != nil {
		if options.LabelSelector != nil {
			opts.LabelSelector = options.LabelSelector.String()
		}
		if options.FieldSelector != nil {
			opts.FieldSelector = options.FieldSelector.String()
		}
		opts.Limit = options.Limit
		opts.Continue = options.Continue
		opts.ResourceVersion = options.ResourceVersion
		opts.ResourceVersionMatch = options.ResourceVersionMatch
	}

	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	objects, continueToken, listRV, err := s.backend.List(sctx, s.config.Kind, namespace, opts)
	if err != nil {
		outcome, apiErr := classifyStorageError(err, fmt.Errorf("failed to list %s: %w", s.config.Resource, err))
		metrics.RecordStorageOperation("list", s.config.Kind, outcome)
		metrics.RecordStorageLatency("list", s.config.Kind, start)
		return nil, apiErr
	}

	list := s.config.NewListFunc()
	if err := setListItems(list, objects, continueToken, listRV); err != nil {
		metrics.RecordStorageOperation("list", s.config.Kind, "error")
		metrics.RecordStorageLatency("list", s.config.Kind, start)
		return nil, err
	}

	metrics.RecordStorageOperation("list", s.config.Kind, "success")
	metrics.RecordStorageLatency("list", s.config.Kind, start)
	return list, nil
}

// PrepareForCreate populates server-owned metadata (namespace, uid, creationTimestamp) so
// that both Ark's referential validation and the generic admission chain see a formed
// object. Idempotent. Name generation is excluded: it belongs in Create's retry loop.
func PrepareForCreate(ctx context.Context, obj runtime.Object) error {
	accessor, err := meta.Accessor(obj)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}
	if accessor.GetNamespace() == "" {
		accessor.SetNamespace(getNamespace(ctx))
	}
	if accessor.GetUID() == "" {
		accessor.SetUID(types.UID(uuid.New().String()))
	}
	if ts := accessor.GetCreationTimestamp(); ts.IsZero() {
		accessor.SetCreationTimestamp(metav1.Now())
	}
	return nil
}

func (s *GenericStorage) Create(ctx context.Context, obj runtime.Object, createValidation rest.ValidateObjectFunc, options *metav1.CreateOptions) (runtime.Object, error) {
	start := time.Now()
	dryRun := options != nil && dryrun.IsDryRun(options.DryRun)

	// Mirrors upstream registry.Store.Create, which runs rest.BeforeCreate before
	// createValidation so admission sees a fully formed object.
	if err := PrepareForCreate(ctx, obj); err != nil {
		metrics.RecordStorageOperation("create", s.config.Kind, "error")
		return nil, err
	}
	accessor, err := meta.Accessor(obj)
	if err != nil {
		metrics.RecordStorageOperation("create", s.config.Kind, "error")
		return nil, fmt.Errorf("failed to access object metadata: %w", err)
	}
	if s.config.ClusterScoped {
		accessor.SetNamespace("")
	}

	// `obj` is passed live, not copied: AdmissionStorage may run Ark's defaulting inside this
	// callback and relies on mutating what gets persisted. See the matching note in Update.
	admit := func() error {
		if createValidation == nil {
			return nil
		}
		if err := createValidation(ctx, obj); err != nil {
			metrics.RecordStorageOperation("create", s.config.Kind, "validation_error")
			return err
		}
		return nil
	}

	// Handle generateName: if name is empty but generateName is set, generate a unique name
	// Retry on name collisions up to maxGenerateNameAttempts
	if accessor.GetName() == "" && accessor.GetGenerateName() != "" {
		return s.createWithGeneratedName(ctx, obj, accessor, admit, dryRun, start)
	}

	if err := s.validateObjectMeta(obj, "create", start); err != nil {
		return nil, err
	}

	if err := admit(); err != nil {
		metrics.RecordStorageLatency("create", s.config.Kind, start)
		return nil, err
	}

	if dryRun {
		metrics.RecordStorageOperation("create", s.config.Kind, "dry_run")
		metrics.RecordStorageLatency("create", s.config.Kind, start)
		return obj, nil
	}

	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	if err := s.backend.Create(sctx, s.config.Kind, accessor.GetNamespace(), accessor.GetName(), obj); err != nil {
		metrics.RecordStorageLatency("create", s.config.Kind, start)
		gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}
		if errors.Is(err, storage.ErrAlreadyExists) {
			metrics.RecordStorageOperation("create", s.config.Kind, "already_exists")
			return nil, apierrors.NewAlreadyExists(gr, accessor.GetName())
		}
		if retryErr := lockTimeoutError(gr, s.config.Kind, "create", err); retryErr != nil {
			return nil, retryErr
		}
		metrics.RecordStorageOperation("create", s.config.Kind, "error")
		return nil, fmt.Errorf("failed to create %s: %w", s.config.SingularName, err)
	}

	metrics.RecordStorageOperation("create", s.config.Kind, "success")
	metrics.RecordStorageLatency("create", s.config.Kind, start)
	return getResource(ctx, s.backend, s.config, accessor.GetName(), &metav1.GetOptions{}, "get")
}

// createWithGeneratedName resolves a generateName request. Each attempt picks a fresh name and
// re-runs admission for it, since policy may key on the name; only a collision is retried.
func (s *GenericStorage) createWithGeneratedName(ctx context.Context, obj runtime.Object, accessor metav1.Object, admit func() error, dryRun bool, start time.Time) (runtime.Object, error) {
	for attempt := 0; attempt < maxGenerateNameAttempts; attempt++ {
		accessor.SetName(names.SimpleNameGenerator.GenerateName(accessor.GetGenerateName()))

		if err := s.validateObjectMeta(obj, "create", start); err != nil {
			return nil, err
		}

		if err := admit(); err != nil {
			metrics.RecordStorageLatency("create", s.config.Kind, start)
			return nil, err
		}

		if dryRun {
			metrics.RecordStorageOperation("create", s.config.Kind, "dry_run")
			metrics.RecordStorageLatency("create", s.config.Kind, start)
			return obj, nil
		}

		sctx, cancel := s.config.storageContext(ctx)
		err := s.backend.Create(sctx, s.config.Kind, accessor.GetNamespace(), accessor.GetName(), obj)
		cancel()

		switch {
		case err == nil:
			metrics.RecordStorageOperation("create", s.config.Kind, "success")
			metrics.RecordStorageLatency("create", s.config.Kind, start)
			return getResource(ctx, s.backend, s.config, accessor.GetName(), &metav1.GetOptions{}, "get")
		case !errors.Is(err, storage.ErrAlreadyExists):
			metrics.RecordStorageLatency("create", s.config.Kind, start)
			gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}
			if retryErr := lockTimeoutError(gr, s.config.Kind, "create", err); retryErr != nil {
				return nil, retryErr
			}
			metrics.RecordStorageOperation("create", s.config.Kind, "error")
			return nil, fmt.Errorf("failed to create %s: %w", s.config.SingularName, err)
		}
	}

	metrics.RecordStorageOperation("create", s.config.Kind, "generate_name_exhausted")
	metrics.RecordStorageLatency("create", s.config.Kind, start)
	gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}
	return nil, apierrors.NewServerTimeout(gr, "create", 1)
}

func (s *GenericStorage) Update(ctx context.Context, name string, objInfo rest.UpdatedObjectInfo, createValidation rest.ValidateObjectFunc, updateValidation rest.ValidateObjectUpdateFunc, forceAllowCreate bool, options *metav1.UpdateOptions) (runtime.Object, bool, error) {
	start := time.Now()
	namespace := s.config.namespace(ctx)

	var dryRunStrategy []string
	if options != nil {
		dryRunStrategy = options.DryRun
	}
	dryRun := dryrun.IsDryRun(dryRunStrategy)

	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	existing, err := s.backend.Get(sctx, s.config.Kind, namespace, name)
	if err != nil {
		if !errors.Is(err, storage.ErrNotFound) {
			outcome, apiErr := classifyStorageError(err, fmt.Errorf("failed to get %s for update: %w", s.config.SingularName, err))
			metrics.RecordStorageOperation("update", s.config.Kind, outcome)
			metrics.RecordStorageLatency("update", s.config.Kind, start)
			return nil, false, apiErr
		}
		if forceAllowCreate {
			return s.createOnMissingUpdate(ctx, objInfo, createValidation, dryRunStrategy)
		}
		metrics.RecordStorageOperation("update", s.config.Kind, "not_found")
		metrics.RecordStorageLatency("update", s.config.Kind, start)
		return nil, false, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}, name)
	}

	var updated runtime.Object
	var updatedAccessor metav1.Object
	for attempt := 0; ; attempt++ {
		updated, updatedAccessor, err = s.prepareUpdate(ctx, objInfo, updateValidation, existing, name, start)
		if err != nil {
			return nil, false, err
		}

		if dryRun {
			metrics.RecordStorageOperation("update", s.config.Kind, "dry_run")
			metrics.RecordStorageLatency("update", s.config.Kind, start)
			return updated, false, nil
		}

		err = s.backend.Update(sctx, s.config.Kind, namespace, name, updated)
		if err == nil {
			break
		}
		if retriesExhausted(sctx, err) {
			return nil, false, handleUpdateError(terminalUpdateError(err, attempt), s.config, "update", name, start)
		}
		metrics.RecordStorageOperation("update", s.config.Kind, "conflict_retry")
		if !waitBeforeRetry(sctx, attempt) {
			return nil, false, handleUpdateError(storage.ErrConflict, s.config, "update", name, start)
		}
		if existing, err = refreshForUpdate(sctx, s.backend, s.config, namespace, name, "update"); err != nil {
			return nil, false, err
		}
	}

	// Finish a graceful deletion: once a terminating object (deletionTimestamp set)
	// has no finalizers left, perform the actual removal now.
	if updatedAccessor.GetDeletionTimestamp() != nil && len(updatedAccessor.GetFinalizers()) == 0 {
		result, err := s.finalizeDelete(sctx, namespace, name, updated, start)
		return result, false, err
	}

	metrics.RecordStorageOperation("update", s.config.Kind, "success")
	metrics.RecordStorageLatency("update", s.config.Kind, start)
	result, err := getResource(ctx, s.backend, s.config, name, &metav1.GetOptions{}, "get")
	return result, false, err
}

func (s *GenericStorage) finalizeDelete(ctx context.Context, namespace, name string, updated runtime.Object, start time.Time) (runtime.Object, error) {
	if err := s.backend.Delete(ctx, s.config.Kind, namespace, name); err != nil {
		return nil, handleUpdateError(err, s.config, "delete", name, start)
	}
	metrics.RecordStorageOperation("update", s.config.Kind, "finalized_delete")
	metrics.RecordStorageLatency("update", s.config.Kind, start)
	return updated, nil
}

// createOnMissingUpdate handles an update to a missing object when forceAllowCreate
// is set: the update becomes an upsert. The dry-run strategy is propagated so a
// dry-run request does not persist via the create path.
func (s *GenericStorage) createOnMissingUpdate(ctx context.Context, objInfo rest.UpdatedObjectInfo, createValidation rest.ValidateObjectFunc, dryRunStrategy []string) (runtime.Object, bool, error) {
	obj, err := objInfo.UpdatedObject(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	created, err := s.Create(ctx, obj, createValidation, &metav1.CreateOptions{DryRun: dryRunStrategy})
	return created, true, err
}

// carryOverServerManagedFields copies server-owned metadata from the stored object
// onto the updated one and returns the updated accessor.
//
// resourceVersion is preserved when the patch omitted it: kubectl strategic merge
// patches may send resourceVersion: null, but the PostgreSQL backend requires a
// non-zero resourceVersion for optimistic concurrency control.
//
// uid and creationTimestamp are carried over because a PUT body omitting them would
// blank them and hand admission an object with empty identity. Mirrors upstream
// rest.BeforeUpdate. The namespace is always taken from the stored object: for
// namespaced kinds it is the request namespace the object was fetched under, for
// cluster-scoped kinds it is empty, so a stray metadata.namespace in the body is
// normalized away on update just as Create clears it.
func carryOverServerManagedFields(existing, updated runtime.Object) metav1.Object {
	existingAccessor, _ := meta.Accessor(existing)
	updatedAccessor, _ := meta.Accessor(updated)
	if updatedAccessor.GetResourceVersion() == "" && existingAccessor.GetResourceVersion() != "" {
		updatedAccessor.SetResourceVersion(existingAccessor.GetResourceVersion())
	}
	if updatedAccessor.GetUID() == "" {
		updatedAccessor.SetUID(existingAccessor.GetUID())
	}
	if ts := updatedAccessor.GetCreationTimestamp(); ts.IsZero() {
		updatedAccessor.SetCreationTimestamp(existingAccessor.GetCreationTimestamp())
	}
	updatedAccessor.SetNamespace(existingAccessor.GetNamespace())
	return updatedAccessor
}

func (s *GenericStorage) Delete(ctx context.Context, name string, deleteValidation rest.ValidateObjectFunc, options *metav1.DeleteOptions) (runtime.Object, bool, error) {
	start := time.Now()
	namespace := s.config.namespace(ctx)
	dryRun := options != nil && dryrun.IsDryRun(options.DryRun)

	sctx, cancel := s.config.storageContext(ctx)
	defer cancel()
	existing, err := s.readForDelete(sctx, namespace, name, start)
	if err != nil {
		return nil, false, err
	}

	if deleteValidation != nil {
		if err := deleteValidation(ctx, existing); err != nil {
			metrics.RecordStorageOperation("delete", s.config.Kind, "validation_error")
			return nil, false, err
		}
	}

	accessor, err := meta.Accessor(existing)
	if err != nil {
		return nil, false, fmt.Errorf("failed to access object metadata: %w", err)
	}

	if err := s.checkDeletePreconditions(options, accessor, name); err != nil {
		return nil, false, err
	}

	if dryRun {
		obj, deleted := s.dryRunDelete(existing, accessor)
		metrics.RecordStorageOperation("delete", s.config.Kind, "dry_run")
		metrics.RecordStorageLatency("delete", s.config.Kind, start)
		return obj, deleted, nil
	}

	// Graceful deletion: an object with finalizers is not removed yet. Mark it by
	// setting deletionTimestamp so controllers can run their finalizers; the actual
	// removal happens in Update once the last finalizer is gone. This mirrors the
	// behavior of the upstream Kubernetes API server.
	if len(accessor.GetFinalizers()) > 0 {
		// A caller that supplied preconditions asked to be told about the conflict rather than
		// have it resolved, and those were checked against the first read only.
		attempts := maxDeleteConflictAttempts
		if options != nil && options.Preconditions != nil {
			attempts = 1
		}
		marked, err := s.markForDeletion(ctx, sctx, namespace, name, existing, deleteValidation, attempts, start)
		if err != nil {
			return nil, false, err
		}
		metrics.RecordStorageOperation("delete", s.config.Kind, "pending_finalizers")
		metrics.RecordStorageLatency("delete", s.config.Kind, start)
		return marked, false, nil
	}

	if err := s.backend.Delete(sctx, s.config.Kind, namespace, name); err != nil {
		return nil, false, handleUpdateError(err, s.config, "delete", name, start)
	}

	metrics.RecordStorageOperation("delete", s.config.Kind, "success")
	metrics.RecordStorageLatency("delete", s.config.Kind, start)
	return existing, true, nil
}

// checkDeletePreconditions returns a conflict error when the request's UID or
// resourceVersion preconditions do not match the stored object.
func (s *GenericStorage) checkDeletePreconditions(options *metav1.DeleteOptions, accessor metav1.Object, name string) error {
	if options == nil || options.Preconditions == nil {
		return nil
	}
	gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}
	pc := options.Preconditions
	if pc.UID != nil && *pc.UID != accessor.GetUID() {
		metrics.RecordStorageOperation("delete", s.config.Kind, "conflict")
		return apierrors.NewConflict(gr, name,
			fmt.Errorf("the UID in the precondition (%v) does not match the UID in record (%v)", *pc.UID, accessor.GetUID()))
	}
	if pc.ResourceVersion != nil && *pc.ResourceVersion != accessor.GetResourceVersion() {
		metrics.RecordStorageOperation("delete", s.config.Kind, "conflict")
		return apierrors.NewConflict(gr, name,
			fmt.Errorf("the ResourceVersion in the precondition (%v) does not match the ResourceVersion in record (%v)", *pc.ResourceVersion, accessor.GetResourceVersion()))
	}
	return nil
}

// dryRunDelete computes the result of a dry-run delete without touching the backend.
// An object with finalizers is returned with deletionTimestamp set (deleted=false),
// mirroring graceful deletion; otherwise the stored object is returned as removed.
func (s *GenericStorage) dryRunDelete(existing runtime.Object, accessor metav1.Object) (runtime.Object, bool) {
	if len(accessor.GetFinalizers()) == 0 {
		return existing, true
	}
	marked := existing.DeepCopyObject()
	if markedAccessor, mErr := meta.Accessor(marked); mErr == nil {
		now := metav1.NewTime(time.Now())
		markedAccessor.SetDeletionTimestamp(&now)
	}
	return marked, false
}

func (s *GenericStorage) readForDelete(sctx context.Context, namespace, name string, start time.Time) (runtime.Object, error) {
	existing, err := s.backend.Get(sctx, s.config.Kind, namespace, name)
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, storage.ErrNotFound) {
		outcome, apiErr := classifyStorageError(err, fmt.Errorf("failed to read %s for delete: %w", s.config.SingularName, err))
		metrics.RecordStorageOperation("delete", s.config.Kind, outcome)
		metrics.RecordStorageLatency("delete", s.config.Kind, start)
		return nil, apiErr
	}
	metrics.RecordStorageOperation("delete", s.config.Kind, "not_found")
	return nil, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}, name)
}

func (s *GenericStorage) DeleteCollection(ctx context.Context, deleteValidation rest.ValidateObjectFunc, options *metav1.DeleteOptions, listOptions *metainternalversion.ListOptions) (runtime.Object, error) {
	if options != nil && len(options.DryRun) > 0 {
		return nil, apierrors.NewBadRequest("dry-run is not supported for collection deletes")
	}
	listOptions, hasLimit := deleteCollectionListOptions(listOptions)

	var items []runtime.Object
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		page, err := s.listFromBackend(ctx, listOptions)
		if err != nil {
			return nil, err
		}
		pageItems, err := meta.ExtractList(page)
		if err != nil {
			return nil, fmt.Errorf("failed to extract %s list: %w", s.config.Resource, err)
		}
		if err := s.deleteItems(ctx, pageItems, deleteValidation, options); err != nil {
			return nil, err
		}
		items = append(items, pageItems...)

		listMeta, err := meta.ListAccessor(page)
		if err != nil {
			return nil, fmt.Errorf("failed to access list metadata: %w", err)
		}
		if hasLimit || listMeta.GetContinue() == "" {
			if err := meta.SetList(page, items); err != nil {
				return nil, fmt.Errorf("failed to set list items: %w", err)
			}
			return page, nil
		}
		listOptions.Continue = listMeta.GetContinue()
		listOptions.ResourceVersion = ""
		listOptions.ResourceVersionMatch = ""
	}
}

func deleteCollectionListOptions(in *metainternalversion.ListOptions) (*metainternalversion.ListOptions, bool) {
	out := &metainternalversion.ListOptions{}
	if in != nil {
		out = in.DeepCopy()
	}
	if out.Limit > 0 {
		return out, true
	}
	out.Limit = deleteCollectionPageSize
	return out, false
}

func (s *GenericStorage) deleteItems(ctx context.Context, items []runtime.Object, deleteValidation rest.ValidateObjectFunc, options *metav1.DeleteOptions) error {
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		accessor, err := meta.Accessor(item)
		if err != nil {
			return fmt.Errorf("failed to access object metadata: %w", err)
		}
		if _, _, err := s.Delete(ctx, accessor.GetName(), deleteValidation, options.DeepCopy()); err != nil && !apierrors.IsNotFound(err) {
			return err
		}
	}
	return nil
}

// markForDeletion stamps deletionTimestamp so finalizers can run, retrying on a lost race. On
// conflict it re-reads and re-runs admission before re-stamping, since the object changed and
// policy must evaluate the version actually being marked. ctx carries the request (admission),
// sctx the storage deadline.
func (s *GenericStorage) markForDeletion(ctx, sctx context.Context, namespace, name string, obj runtime.Object, deleteValidation rest.ValidateObjectFunc, attempts int, start time.Time) (runtime.Object, error) {
	for attempt := 0; ; attempt++ {
		accessor, err := meta.Accessor(obj)
		if err != nil {
			return nil, fmt.Errorf("failed to access object metadata: %w", err)
		}
		// Already marked, either by the caller's earlier read or by whoever won the race; the
		// first timestamp is the one that counts, so leave it alone.
		if accessor.GetDeletionTimestamp() != nil {
			return obj, nil
		}

		// Stamp a copy: a write that conflicts must not leave a deletionTimestamp behind on an
		// object that was never persisted, since the next attempt would read it as already marked.
		marked := obj.DeepCopyObject()
		markedAccessor, err := meta.Accessor(marked)
		if err != nil {
			return nil, fmt.Errorf("failed to access object metadata: %w", err)
		}
		now := metav1.NewTime(time.Now())
		markedAccessor.SetDeletionTimestamp(&now)

		err = s.backend.Update(sctx, s.config.Kind, namespace, name, marked)
		if err == nil {
			return marked, nil
		}
		if !errors.Is(err, storage.ErrConflict) || attempt >= attempts-1 {
			return nil, handleUpdateError(err, s.config, "delete", name, start)
		}

		if obj, err = s.refreshForDeletion(ctx, sctx, namespace, name, deleteValidation); err != nil {
			return nil, err
		}
	}
}

// refreshForDeletion re-reads an object after a delete conflict and re-runs admission on it.
func (s *GenericStorage) refreshForDeletion(ctx, sctx context.Context, namespace, name string, deleteValidation rest.ValidateObjectFunc) (runtime.Object, error) {
	obj, err := s.backend.Get(sctx, s.config.Kind, namespace, name)
	if err != nil {
		// Only a genuine miss means the winner of the race finished the delete outright.
		// Reporting NotFound for anything else — a timeout on the shared sctx budget, a
		// dropped connection — tells the client the object is gone when it is still there
		// with finalizers and no deletionTimestamp, since 404 reads as success for a delete.
		if !errors.Is(err, storage.ErrNotFound) {
			metrics.RecordStorageOperation("delete", s.config.Kind, "error")
			return nil, fmt.Errorf("failed to re-read %s during delete: %w", s.config.SingularName, err)
		}
		metrics.RecordStorageOperation("delete", s.config.Kind, "not_found")
		gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}
		return nil, apierrors.NewNotFound(gr, name)
	}
	if deleteValidation != nil {
		if err := deleteValidation(ctx, obj); err != nil {
			metrics.RecordStorageOperation("delete", s.config.Kind, "validation_error")
			return nil, err
		}
	}
	return obj, nil
}

func (s *GenericStorage) Watch(ctx context.Context, options *metainternalversion.ListOptions) (watch.Interface, error) {
	if s.useCache(options) {
		return s.watchFromCache(ctx, options)
	}
	namespace := s.config.namespace(ctx)
	opts := storage.WatchOptions{}
	if options != nil {
		if options.LabelSelector != nil {
			opts.LabelSelector = options.LabelSelector.String()
		}
		if options.FieldSelector != nil {
			opts.FieldSelector = options.FieldSelector.String()
		}
		opts.ResourceVersion = options.ResourceVersion
		opts.AllowWatchBookmarks = options.AllowWatchBookmarks
		opts.SendInitialEvents = options.SendInitialEvents != nil && *options.SendInitialEvents
	}

	watcher, err := s.backend.Watch(ctx, s.config.Kind, namespace, opts)
	if err != nil {
		var tooLarge *storage.TooLargeResourceVersionError
		if errors.As(err, &tooLarge) {
			return errorWatcher(resourceVersionError(err)), nil
		}
		if errors.Is(err, storage.ErrInvalidRequest) {
			return nil, apierrors.NewBadRequest(err.Error())
		}
		if errors.Is(err, storage.ErrResourceExpired) {
			return nil, apierrors.NewResourceExpired(err.Error())
		}
		return nil, err
	}
	return watcher, nil
}

func (s *GenericStorage) ConvertToTable(ctx context.Context, obj, tableOptions runtime.Object) (*metav1.Table, error) {
	columns := s.getColumnDefinitions()
	table := &metav1.Table{
		ColumnDefinitions: columns,
	}

	if items, err := meta.ExtractList(obj); err == nil {
		for _, item := range items {
			table.Rows = append(table.Rows, s.objectToTableRow(item))
		}
		// Propagate list metadata so paginating clients (kubectl defaults to
		// Table output) can read metadata.continue and fetch subsequent pages.
		if listMeta, err := meta.ListAccessor(obj); err == nil {
			table.ResourceVersion = listMeta.GetResourceVersion()
			table.Continue = listMeta.GetContinue()
			table.RemainingItemCount = listMeta.GetRemainingItemCount()
		}
		return table, nil
	}

	if objMeta, err := meta.Accessor(obj); err == nil {
		table.ResourceVersion = objMeta.GetResourceVersion()
	}
	table.Rows = append(table.Rows, s.objectToTableRow(obj))
	return table, nil
}

func (s *GenericStorage) getColumnDefinitions() []metav1.TableColumnDefinition {
	defs := []metav1.TableColumnDefinition{
		{Name: "Name", Type: "string", Format: "name"},
	}

	if s.printerColumns != nil {
		for _, col := range s.printerColumns.GetColumns(s.config.Kind) {
			format := ""
			if col.Type == columnTypeDate {
				format = columnTypeDate
			}
			defs = append(defs, metav1.TableColumnDefinition{
				Name:        col.Name,
				Type:        col.Type,
				Format:      format,
				Description: col.Description,
				Priority:    col.Priority,
			})
		}
	}

	return defs
}

func (s *GenericStorage) objectToTableRow(obj runtime.Object) metav1.TableRow {
	accessor, _ := meta.Accessor(obj)
	cells := []interface{}{accessor.GetName()}

	if s.printerColumns != nil {
		for _, col := range s.printerColumns.GetColumns(s.config.Kind) {
			cells = append(cells, s.printerColumns.EvaluateCell(col, obj))
		}
	}

	return metav1.TableRow{
		Object: runtime.RawExtension{Object: obj},
		Cells:  cells,
	}
}

func getNamespace(ctx context.Context) string {
	if reqInfo, ok := genericrequest.RequestInfoFrom(ctx); ok {
		return reqInfo.Namespace
	}
	return defaultNamespace
}

func handleUpdateError(err error, cfg ResourceConfig, operation, name string, start time.Time) error {
	metrics.RecordStorageLatency(operation, cfg.Kind, start)
	gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: cfg.Resource}
	if errors.Is(err, storage.ErrConflict) {
		metrics.RecordStorageOperation(operation, cfg.Kind, "conflict")
		return apierrors.NewConflict(gr, name, err)
	}
	if errors.Is(err, storage.ErrNotFound) {
		metrics.RecordStorageOperation(operation, cfg.Kind, "not_found")
		return apierrors.NewNotFound(gr, name)
	}
	if retryErr := lockTimeoutError(gr, cfg.Kind, operation, err); retryErr != nil {
		return retryErr
	}
	metrics.RecordStorageOperation(operation, cfg.Kind, "error")
	return fmt.Errorf("failed to %s %s: %w", operation, cfg.SingularName, err)
}

// lockTimeoutError turns a write that gave up waiting for a row lock into a
// ServerTimeout with a retry delay. The write changed nothing, and the delay
// becomes a Retry-After header, so client-go retries it on its own.
func lockTimeoutError(gr schema.GroupResource, kind, operation string, err error) error {
	if !errors.Is(err, storage.ErrWriteLockTimeout) {
		return nil
	}
	metrics.RecordStorageOperation(operation, kind, "lock_timeout")
	return apierrors.NewServerTimeout(gr, operation, 1)
}

func setListItems(list runtime.Object, objects []runtime.Object, continueToken string, listRV int64) error {
	if err := meta.SetList(list, objects); err != nil {
		return fmt.Errorf("failed to set list items: %w", err)
	}
	accessor, err := meta.ListAccessor(list)
	if err != nil {
		return fmt.Errorf("failed to access list metadata: %w", err)
	}
	// listRV is the backend's store head revision: always at or above the purge
	// floor, so the list→watch handoff never resumes below the floor, and set
	// even for an empty kind so a watch can still resume. The PostgreSQL backend
	// reports at least its head revision base; leave the RV unset on zero.
	if listRV > 0 {
		accessor.SetResourceVersion(strconv.FormatInt(listRV, 10))
	}
	if continueToken != "" {
		accessor.SetContinue(continueToken)
	}
	return nil
}
