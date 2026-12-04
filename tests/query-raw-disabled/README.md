# Query Raw Disabled Test

Tests that the controller does not write `status.response.raw` when `ARK_QUERY_STORE_RAW` is `false`.

## What it tests
- The controller Deployment runs with `ARK_QUERY_STORE_RAW=false`
- A Query completes with `phase: done` and its `content` and `target` set
- `status.response.raw` is absent

## Running
This test needs the controller installed with `controllerManager.storeQueryRaw=false`. It runs in its own CI job and is excluded from the standard run by the `query-raw-disabled` label.

```bash
chainsaw test --selector 'query-raw-disabled'
```

A pass shows that a Query stays complete without carrying the conversation in the Query object.
