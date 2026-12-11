/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"github.com/prometheus/client_golang/prometheus"
	ctrlmetrics "sigs.k8s.io/controller-runtime/pkg/metrics"
)

var orderGuardExpirations = prometheus.NewCounterVec(
	prometheus.CounterOpts{
		Name: "ark_apiserver_watch_cache_order_expirations_total",
		Help: "Watches expired with 410 because a row committed out of resource version order. Should stay near zero; a sustained rate means the backend is not assigning resource versions in commit order.",
	},
	[]string{"kind"},
)

func init() {
	ctrlmetrics.Registry.MustRegister(orderGuardExpirations)
}
