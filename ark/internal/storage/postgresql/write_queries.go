/* Copyright 2025. McKinsey & Company */

package postgresql

const insertResourceSQL = `WITH lb AS MATERIALIZED (SELECT set_config('lock_timeout', '2000', true))
		INSERT INTO resources (kind, namespace, name, uid, spec, status, labels, annotations, finalizers, owner_references, api_version)
		SELECT $1::text, $2::text, $3::text, $4::text, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::text FROM lb
		RETURNING resource_version, generation, created_at
	`

const updateResourceSQL = `WITH lb AS MATERIALIZED (SELECT set_config('lock_timeout', '2000', true))
		UPDATE resources
		SET spec = $1::jsonb, status = $2::jsonb, labels = $3::jsonb, annotations = $4::jsonb,
		    finalizers = $5::jsonb, owner_references = $6::jsonb,
		    deletion_timestamp = COALESCE($7::timestamptz, deletion_timestamp),
		    generation = CASE WHEN spec IS DISTINCT FROM $1::jsonb
		                       OR ($7::timestamptz IS NOT NULL AND deletion_timestamp IS NULL)
		                      THEN generation + 1 ELSE generation END,
		    resource_version = nextval('resources_resource_version_seq'), updated_at = NOW()
		WHERE kind = $8 AND namespace = $9 AND name = $10 AND resource_version = $11 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM lb)
		RETURNING resource_version, generation, uid, created_at
	`

const updateStatusSQL = `WITH lb AS MATERIALIZED (SELECT set_config('lock_timeout', '2000', true))
		UPDATE resources
		SET status = $1::jsonb, resource_version = nextval('resources_resource_version_seq'), updated_at = NOW()
		WHERE kind = $2 AND namespace = $3 AND name = $4 AND resource_version = $5 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM lb)
		RETURNING resource_version
	`

const deleteResourceSQL = `WITH lb AS MATERIALIZED (SELECT set_config('lock_timeout', '2000', true))
		UPDATE resources
		SET deleted_at = NOW(), resource_version = nextval('resources_resource_version_seq'), updated_at = NOW()
		WHERE kind = $1 AND namespace = $2 AND name = $3 AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM lb)
		RETURNING resource_version
	`
