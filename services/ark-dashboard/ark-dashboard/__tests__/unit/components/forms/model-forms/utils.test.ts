import { describe, expect, it } from 'vitest';

import { createSchema } from '@/components/forms/model-forms/schema';
import type { FormValues } from '@/components/forms/model-forms/schema';
import {
  CLEAR_BASE_URL_VALUE,
  buildBaseUrlMode,
  buildBaseUrlValueSource,
  createConfig,
  createModelUpdateConfig,
  getDefaultValuesForUpdate,
  getHeadersForUpdate,
  getSecretKeyRefsForUpdate,
  mapBaseUrlState,
  providerSupportsHeaders,
} from '@/components/forms/model-forms/utils';
import type { Model } from '@/lib/services';

describe('mapBaseUrlState', () => {
  it('reads a configuration reference', () => {
    expect(
      mapBaseUrlState({
        valueFrom: { configMapKeyRef: { name: 'ai-gateway', key: 'value' } },
      }),
    ).toEqual({
      kind: 'configuration',
      configurationName: 'ai-gateway',
      configurationKey: 'value',
    });
  });

  it('reads a legacy literal value', () => {
    expect(mapBaseUrlState({ value: 'https://api.openai.com/v1' })).toEqual({
      kind: 'literal',
      url: 'https://api.openai.com/v1',
    });
  });

  it('reports unset when there is no source', () => {
    expect(mapBaseUrlState(undefined)).toEqual({ kind: 'unset' });
  });

  it('reads a legacy literal value written as a bare string (kubectl shorthand)', () => {
    expect(mapBaseUrlState('https://legacy.example/v1')).toEqual({
      kind: 'literal',
      url: 'https://legacy.example/v1',
    });
  });

  it('reports unset for an empty bare string', () => {
    expect(mapBaseUrlState('')).toEqual({ kind: 'unset' });
  });
});

describe('buildBaseUrlMode', () => {
  it('carries the original configuration name and key', () => {
    expect(
      buildBaseUrlMode({
        kind: 'configuration',
        configurationName: 'ai-gateway',
        configurationKey: 'url',
      }),
    ).toEqual({ originalName: 'ai-gateway', originalKey: 'url' });
  });

  it('carries the literal url forward as a fallback, not an original', () => {
    expect(
      buildBaseUrlMode({ kind: 'literal', url: 'https://legacy.example/v1' }),
    ).toEqual({ literalUrl: 'https://legacy.example/v1' });
  });

  it('has no fallback for an unset base url', () => {
    expect(buildBaseUrlMode({ kind: 'unset' })).toEqual({});
  });
});

describe('buildBaseUrlValueSource', () => {
  it('writes a configMapKeyRef when a configuration is selected', () => {
    expect(buildBaseUrlValueSource('ai-gateway')).toEqual({
      valueFrom: { configMapKeyRef: { name: 'ai-gateway', key: 'value' } },
    });
  });

  it('preserves the original key when the configuration is unchanged', () => {
    expect(
      buildBaseUrlValueSource('ai-gateway', {
        originalName: 'ai-gateway',
        originalKey: 'url',
      }),
    ).toEqual({
      valueFrom: { configMapKeyRef: { name: 'ai-gateway', key: 'url' } },
    });
  });

  it('falls back to the value key when the configuration changes', () => {
    expect(
      buildBaseUrlValueSource('other-gateway', {
        originalName: 'ai-gateway',
        originalKey: 'url',
      }),
    ).toEqual({
      valueFrom: { configMapKeyRef: { name: 'other-gateway', key: 'value' } },
    });
  });

  it('preserves a legacy literal url when no configuration is selected', () => {
    expect(
      buildBaseUrlValueSource(undefined, {
        literalUrl: 'https://legacy.example/v1',
      }),
    ).toEqual({ value: 'https://legacy.example/v1' });
  });

  it('returns undefined when there is neither a configuration nor a literal fallback', () => {
    expect(buildBaseUrlValueSource(undefined)).toBeUndefined();
    expect(buildBaseUrlValueSource('')).toBeUndefined();
  });

  it('clears the value even when a literal fallback exists, given the explicit clear sentinel', () => {
    expect(
      buildBaseUrlValueSource(CLEAR_BASE_URL_VALUE, {
        literalUrl: 'https://legacy.example/v1',
      }),
    ).toBeUndefined();
  });
});

describe('createSchema - editing a model with a legacy literal base URL', () => {
  const openaiValues = {
    name: 'my-model',
    provider: 'openai' as const,
    model: 'gpt-4o-mini',
    secret: 'openai-token',
  };

  it('requires a configuration when there is no literal fallback', () => {
    const schema = createSchema(false);
    const result = schema.safeParse({ ...openaiValues, baseUrl: '' });
    expect(result.success).toBe(false);
  });

  it('does not require a configuration when a literal fallback exists', () => {
    const schema = createSchema(true);
    const result = schema.safeParse({ ...openaiValues, baseUrl: '' });
    expect(result.success).toBe(true);
  });

  it('leaves bedrock base URL optional either way', () => {
    const bedrockValues = {
      name: 'my-model',
      provider: 'bedrock' as const,
      model: 'anthropic.claude-v2',
      bedrockAuthMethod: 'iam' as const,
      bedrockApiKeySecretName: '',
      bedrockAccessKeyIdSecretName: 'access-key',
      bedrockSecretAccessKeySecretName: 'secret-key',
      baseUrl: '',
      region: '',
      modelARN: '',
    };
    expect(createSchema(false).safeParse(bedrockValues).success).toBe(true);
    expect(createSchema(true).safeParse(bedrockValues).success).toBe(true);
  });
});

describe('createConfig - preserving a legacy literal base URL on submit', () => {
  it('keeps the original literal value when the field is left untouched', () => {
    const formValues = {
      name: 'my-model',
      provider: 'openai',
      model: 'gpt-4o-mini',
      secret: 'openai-token',
      baseUrl: '',
    } as FormValues;

    const config = createConfig(formValues, {
      literalUrl: 'https://legacy.example/v1',
    });

    expect(config.openai?.baseUrl).toEqual({
      value: 'https://legacy.example/v1',
    });
  });

  it('migrates to a configuration once one is selected', () => {
    const formValues = {
      name: 'my-model',
      provider: 'openai',
      model: 'gpt-4o-mini',
      secret: 'openai-token',
      baseUrl: 'ai-gateway',
    } as FormValues;

    const config = createConfig(formValues, {
      literalUrl: 'https://legacy.example/v1',
    });

    expect(config.openai?.baseUrl).toEqual({
      valueFrom: { configMapKeyRef: { name: 'ai-gateway', key: 'value' } },
    });
  });

  it('bedrock: clears a legacy literal base URL when "None" is explicitly selected', () => {
    const formValues = {
      name: 'my-bedrock-model',
      provider: 'bedrock',
      model: 'anthropic.claude-v2',
      bedrockAuthMethod: 'iam',
      bedrockApiKeySecretName: '',
      bedrockAccessKeyIdSecretName: 'access-key',
      bedrockSecretAccessKeySecretName: 'secret-key',
      baseUrl: CLEAR_BASE_URL_VALUE,
      region: '',
      modelARN: '',
    } as FormValues;

    const config = createConfig(formValues, {
      literalUrl: 'https://legacy-bedrock.example/v1',
    });

    expect(config.bedrock?.baseUrl).toBeUndefined();
  });
});

describe('model headers', () => {
  const headers = [{ name: 'X-Tenant', value: { value: 'acme' } }];
  const formValues = {
    name: 'my-model',
    provider: 'openai',
    model: 'gpt-4o-mini',
    secret: 'openai-token',
    baseUrl: 'ai-gateway',
  } as FormValues;

  it('adds headers to supported providers only when present', () => {
    expect(createConfig(formValues, {}, headers).openai?.headers).toEqual(
      headers,
    );
    expect(createConfig(formValues).openai).not.toHaveProperty('headers');
    expect(providerSupportsHeaders('anthropic')).toBe(true);
    expect(providerSupportsHeaders('bedrock')).toBe(false);
  });

  it('reads headers from the provider config of a model', () => {
    const model = {
      provider: 'openai',
      config: { openai: { headers } },
    } as unknown as Model;
    expect(getHeadersForUpdate(model)).toEqual(headers);
    expect(getHeadersForUpdate({ ...model, config: {} })).toEqual([]);
  });
});

describe('createModelUpdateConfig - preserving secret key references', () => {
  const secretRef = (name: string, key: string) => ({
    valueFrom: { secretKeyRef: { name, key } },
  });

  const roundTrip = (model: Model) =>
    createModelUpdateConfig(
      getDefaultValuesForUpdate(model),
      buildBaseUrlMode({ kind: 'unset' }),
      [],
      getSecretKeyRefsForUpdate(model),
    ) as Record<string, Record<string, unknown>>;

  it('keeps the IAM keys of a bedrock model created by the CLI', () => {
    const model = {
      id: 'claude',
      name: 'claude',
      provider: 'bedrock',
      model: 'anthropic.claude',
      config: {
        bedrock: {
          region: { value: 'us-east-1' },
          accessKeyId: secretRef('bedrock-creds', 'access-key-id'),
          secretAccessKey: secretRef('bedrock-creds', 'secret-access-key'),
        },
      },
    } as unknown as Model;

    const config = roundTrip(model);

    expect(config.bedrock.accessKeyId).toEqual(
      secretRef('bedrock-creds', 'access-key-id'),
    );
    expect(config.bedrock.secretAccessKey).toEqual(
      secretRef('bedrock-creds', 'secret-access-key'),
    );
  });

  it('keeps the api key of a bedrock model using API key auth', () => {
    const model = {
      id: 'claude',
      name: 'claude',
      provider: 'bedrock',
      model: 'anthropic.claude',
      config: {
        bedrock: { apiKey: secretRef('bedrock-key', 'bedrock-api-key') },
      },
    } as unknown as Model;

    expect(roundTrip(model).bedrock.apiKey).toEqual(
      secretRef('bedrock-key', 'bedrock-api-key'),
    );
  });

  it('keeps the api-key key of an openai model', () => {
    const model = {
      id: 'gpt',
      name: 'gpt',
      provider: 'openai',
      model: 'gpt-4o',
      config: {
        openai: {
          apiKey: secretRef('openai-secret', 'api-key'),
          baseUrl: { value: 'https://api.openai.com/v1' },
        },
      },
    } as unknown as Model;

    const config = createModelUpdateConfig(
      getDefaultValuesForUpdate(model),
      buildBaseUrlMode({ kind: 'literal', url: 'https://api.openai.com/v1' }),
      [],
      getSecretKeyRefsForUpdate(model),
    ) as Record<string, Record<string, unknown>>;

    expect(config.openai.apiKey).toEqual(secretRef('openai-secret', 'api-key'));
  });

  it('keeps the key of an azure api key', () => {
    const model = {
      id: 'az',
      name: 'az',
      provider: 'azure',
      model: 'gpt-4o',
      config: {
        azure: { auth: { apiKey: secretRef('azure-secret', 'api-key') } },
      },
    } as unknown as Model;

    const config = roundTrip(model);

    expect(config.azure.auth).toEqual({
      apiKey: secretRef('azure-secret', 'api-key'),
    });
  });

  it('resets the key to token when a different secret is chosen', () => {
    const model = {
      id: 'claude',
      name: 'claude',
      provider: 'bedrock',
      model: 'anthropic.claude',
      config: {
        bedrock: {
          accessKeyId: secretRef('bedrock-creds', 'access-key-id'),
          secretAccessKey: secretRef('bedrock-creds', 'secret-access-key'),
        },
      },
    } as unknown as Model;

    const formValues = {
      ...getDefaultValuesForUpdate(model),
      bedrockAccessKeyIdSecretName: 'other-secret',
    } as FormValues;

    const config = createModelUpdateConfig(
      formValues,
      {},
      [],
      getSecretKeyRefsForUpdate(model),
    ) as Record<string, Record<string, unknown>>;

    expect(config.bedrock.accessKeyId).toEqual(
      secretRef('other-secret', 'token'),
    );
    expect(config.bedrock.secretAccessKey).toEqual(
      secretRef('bedrock-creds', 'secret-access-key'),
    );
  });

  it('defaults new references to token', () => {
    const config = createConfig({
      name: 'gpt',
      provider: 'openai',
      model: 'gpt-4o',
      secret: 'openai-secret',
      baseUrl: 'ai-gateway',
    } as FormValues);

    expect(config.openai?.apiKey).toEqual(secretRef('openai-secret', 'token'));
  });
});
