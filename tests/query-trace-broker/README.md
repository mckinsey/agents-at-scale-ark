# query-trace-broker

The controller stores the full message trace of a team query in the broker of its namespace.

## What it tests
- A namespace with `ark-config-broker` gets the trace written to the broker, keyed by the Query UID, and the `TraceStored` condition
- With a durable broker store (Postgres lane) `status.response.raw` holds only the final answer and the reason is `Stored`
- With the in-memory broker (etcd lane) `raw` keeps every message and the reason is `StoredInMemory`
- Deleting the Query deletes its trace

## Running
```bash
chainsaw test
```

Successful completion validates that the broker holds the complete trace while the Query status stays bounded.
