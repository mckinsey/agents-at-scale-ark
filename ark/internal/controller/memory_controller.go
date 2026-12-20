/* Copyright 2025. McKinsey & Company */

package controller

import (
	"context"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	logf "sigs.k8s.io/controller-runtime/pkg/log"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/common"
)

// addressResolutionRetryInterval is the safety-net retry poll used when
// address resolution fails; Watches handle the common recovery case.
const addressResolutionRetryInterval = time.Minute

// MemoryReconciler reconciles a Memory object
type MemoryReconciler struct {
	client.Client
	Scheme   *runtime.Scheme
	resolver *common.ValueSourceResolver
}

// +kubebuilder:rbac:groups=ark.mckinsey.com,resources=memories,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=ark.mckinsey.com,resources=memories/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=ark.mckinsey.com,resources=memories/finalizers,verbs=update
// +kubebuilder:rbac:groups="",resources=events,verbs=create;patch
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=services,verbs=get;list;watch

func (r *MemoryReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	log := logf.FromContext(ctx)

	var memory arkv1alpha1.Memory
	if err := r.Get(ctx, req.NamespacedName, &memory); err != nil {
		if errors.IsNotFound(err) {
			log.Info("Memory deleted", "memory", req.Name)
			return ctrl.Result{}, nil
		}
		log.Error(err, "unable to fetch Memory")
		return ctrl.Result{}, err
	}

	// State machine approach following MCPServer pattern
	if memory.Status.Phase == statusReady {
		if r.addressUnchanged(ctx, memory) {
			return ctrl.Result{}, nil
		}
		log.Info("Memory address changed; re-resolving", "memory", memory.Name)
	}

	switch memory.Status.Phase {
	case statusReady, statusRunning, statusError:
		// error is retryable, not terminal
		return r.processMemory(ctx, memory)
	default:
		if err := r.updateStatus(ctx, memory, statusRunning, "Resolving memory address"); err != nil {
			return ctrl.Result{}, err
		}
		return ctrl.Result{}, nil
	}
}

func (r *MemoryReconciler) addressUnchanged(ctx context.Context, memory arkv1alpha1.Memory) bool {
	resolved, err := r.getResolver().ResolveValueSource(ctx, memory.Spec.Address, memory.Namespace)
	return err == nil && memory.Status.LastResolvedAddress != nil && *memory.Status.LastResolvedAddress == resolved
}

func (r *MemoryReconciler) getResolver() *common.ValueSourceResolver {
	if r.resolver == nil {
		r.resolver = common.NewValueSourceResolver(r.Client)
	}
	return r.resolver
}

func (r *MemoryReconciler) processMemory(ctx context.Context, memory arkv1alpha1.Memory) (ctrl.Result, error) {
	log := logf.FromContext(ctx)

	resolver := r.getResolver()
	resolvedAddress, err := resolver.ResolveValueSource(ctx, memory.Spec.Address, memory.Namespace)
	if err != nil {
		log.Error(err, "failed to resolve Memory address", "memory", memory.Name)
		if err := r.updateStatus(ctx, memory, statusError, fmt.Sprintf("Failed to resolve address: %v", err)); err != nil {
			return ctrl.Result{}, err
		}
		return ctrl.Result{RequeueAfter: addressResolutionRetryInterval}, nil
	}

	// Update last resolved address in status
	memory.Status.LastResolvedAddress = &resolvedAddress

	// Validate the resolved address (basic validation)
	if err := r.validateMemoryAddress(resolvedAddress); err != nil {
		log.Error(err, "invalid memory address", "memory", memory.Name, "address", resolvedAddress)
		if err := r.updateStatus(ctx, memory, statusError, fmt.Sprintf("Invalid address: %v", err)); err != nil {
			return ctrl.Result{}, err
		}
		return ctrl.Result{RequeueAfter: addressResolutionRetryInterval}, nil
	}

	// Mark as ready
	if err := r.updateStatus(ctx, memory, statusReady, "Memory address resolved and validated"); err != nil {
		return ctrl.Result{}, err
	}

	return ctrl.Result{}, nil
}

// updateStatus updates the Memory status following the same pattern as MCPServer controller
func (r *MemoryReconciler) updateStatus(ctx context.Context, memory arkv1alpha1.Memory, status, message string) error {
	if ctx.Err() != nil {
		return nil
	}
	memory.Status.Phase = status
	memory.Status.Message = message
	err := r.Status().Update(ctx, &memory)
	if err != nil {
		logf.FromContext(ctx).Error(err, "failed to update Memory status", "status", status)
	}
	return err
}

func (r *MemoryReconciler) validateMemoryAddress(address string) error {
	if address == "" {
		return fmt.Errorf("address cannot be empty")
	}
	// Add more validation as needed (URL format, reachability, etc.)
	return nil
}

// SetupWithManager sets up the controller with the Manager.
func (r *MemoryReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&arkv1alpha1.Memory{}).
		Watches(&corev1.Secret{}, handler.EnqueueRequestsFromMapFunc(r.mapSecretToMemories)).
		Watches(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(r.mapConfigMapToMemories)).
		Named("memory").
		Complete(r)
}

// mapSecretToMemories enqueues Memories whose address references the Secret.
func (r *MemoryReconciler) mapSecretToMemories(ctx context.Context, obj client.Object) []reconcile.Request {
	return r.mapDependencyToMemories(ctx, obj, func(vf *arkv1alpha1.ValueFromSource) bool {
		return vf.SecretKeyRef != nil && vf.SecretKeyRef.Name == obj.GetName()
	})
}

// mapConfigMapToMemories enqueues Memories whose address references the ConfigMap.
func (r *MemoryReconciler) mapConfigMapToMemories(ctx context.Context, obj client.Object) []reconcile.Request {
	return r.mapDependencyToMemories(ctx, obj, func(vf *arkv1alpha1.ValueFromSource) bool {
		return vf.ConfigMapKeyRef != nil && vf.ConfigMapKeyRef.Name == obj.GetName()
	})
}

func (r *MemoryReconciler) mapDependencyToMemories(ctx context.Context, obj client.Object, matches func(*arkv1alpha1.ValueFromSource) bool) []reconcile.Request {
	return mapDependencyRequests(ctx, r.Client, obj, &arkv1alpha1.MemoryList{},
		func(l *arkv1alpha1.MemoryList) []arkv1alpha1.Memory { return l.Items },
		func(m arkv1alpha1.Memory) bool {
			vf := m.Spec.Address.ValueFrom
			return vf != nil && matches(vf)
		},
		func(m arkv1alpha1.Memory) types.NamespacedName {
			return types.NamespacedName{Name: m.Name, Namespace: m.Namespace}
		})
}
