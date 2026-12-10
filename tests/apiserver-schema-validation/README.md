# apiserver-schema-validation

Checks that CRD schema enums and defaults apply the same way on the etcd and postgresql backends.

## What it tests
- MCPServer `transport: SSE` and `transport: websocket` are rejected with the schema signature (`Unsupported value ... supported values`)
- An Agent tool `type` and a Query `target.type` outside their enums are rejected the same way
- An MCPServer without `transport` is stored with `transport: http`
- An HTTP Tool without `method` is stored with `method: GET`

An explicit `transport: ""` is not covered: etcd rejects it, while the postgresql backend stores it as `http` (see the PostgreSQL storage backend docs).

## Running
```bash
chainsaw test tests/apiserver-schema-validation
```
