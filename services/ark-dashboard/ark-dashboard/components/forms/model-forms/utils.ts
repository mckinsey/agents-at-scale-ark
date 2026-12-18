import type {
  AgentHeader,
  Model,
  ModelCreateRequest,
  ModelUpdateRequest,
} from '@/lib/services';

import type { FormValues } from './schema';

export const BASE_URL_CONFIGURATION_KEY = 'value';

// Sentinel written by the Base URL field's "None" option (bedrock only) to
// mean "explicitly clear", distinct from an untouched field left as ''.
export const CLEAR_BASE_URL_VALUE = '__none__';

export type BaseUrlFieldState =
  | {
      kind: 'configuration';
      configurationName: string;
      configurationKey: string;
    }
  | { kind: 'literal'; url: string }
  | { kind: 'unset' };

export type BaseUrlMode = {
  originalName?: string;
  originalKey?: string;
  literalUrl?: string;
};

type BaseUrlValueSource = {
  value?: string;
  valueFrom?: { configMapKeyRef?: { name: string; key: string } };
};

export function mapBaseUrlState(rawBaseUrl: unknown): BaseUrlFieldState {
  if (typeof rawBaseUrl === 'string') {
    return rawBaseUrl
      ? { kind: 'literal', url: rawBaseUrl }
      : { kind: 'unset' };
  }
  const source =
    rawBaseUrl && typeof rawBaseUrl === 'object'
      ? (rawBaseUrl as BaseUrlValueSource)
      : undefined;
  const configMapKeyRef = source?.valueFrom?.configMapKeyRef;
  if (configMapKeyRef?.name) {
    return {
      kind: 'configuration',
      configurationName: configMapKeyRef.name,
      configurationKey: configMapKeyRef.key || BASE_URL_CONFIGURATION_KEY,
    };
  }
  if (source?.value) {
    return { kind: 'literal', url: source.value };
  }
  return { kind: 'unset' };
}

export function buildBaseUrlMode(state: BaseUrlFieldState): BaseUrlMode {
  if (state.kind === 'configuration') {
    return {
      originalName: state.configurationName,
      originalKey: state.configurationKey,
    };
  }
  if (state.kind === 'literal') {
    return { literalUrl: state.url };
  }
  return {};
}

export function buildBaseUrlValueSource(
  configurationName: string | undefined | null,
  mode: BaseUrlMode = {},
): BaseUrlValueSource | undefined {
  if (configurationName === CLEAR_BASE_URL_VALUE) {
    return undefined;
  }
  if (!configurationName) {
    return mode.literalUrl ? { value: mode.literalUrl } : undefined;
  }
  const key =
    mode.originalKey && configurationName === mode.originalName
      ? mode.originalKey
      : BASE_URL_CONFIGURATION_KEY;
  return { valueFrom: { configMapKeyRef: { name: configurationName, key } } };
}

export const DEFAULT_SECRET_KEY = 'token';

export type SecretRefField =
  | 'apiKey'
  | 'bedrockApiKey'
  | 'bedrockAccessKeyId'
  | 'bedrockSecretAccessKey';

export type SecretKeyRef = { name: string; key: string };

export type SecretKeyRefs = Partial<Record<SecretRefField, SecretKeyRef>>;

type SecretValueSource = { valueFrom: { secretKeyRef: SecretKeyRef } };

function buildSecretValueSource(
  field: SecretRefField,
  secretName: string,
  originalRefs: SecretKeyRefs,
): SecretValueSource {
  const original = originalRefs[field];
  const key =
    original?.key && original.name === secretName
      ? original.key
      : DEFAULT_SECRET_KEY;
  return { valueFrom: { secretKeyRef: { name: secretName, key } } };
}

const HEADER_SUPPORTED_PROVIDERS: ReadonlySet<FormValues['provider']> = new Set(
  ['openai', 'azure', 'anthropic'],
);

export function providerSupportsHeaders(
  provider: FormValues['provider'],
): boolean {
  return HEADER_SUPPORTED_PROVIDERS.has(provider);
}

export function createConfig(
  formValues: FormValues,
  baseUrlMode: BaseUrlMode = {},
  headers: AgentHeader[] = [],
  originalSecretRefs: SecretKeyRefs = {},
): ModelCreateRequest['config'] {
  const config: ModelCreateRequest['config'] = {};
  const headersConfig = headers.length > 0 ? { headers } : {};
  switch (formValues.provider) {
    case 'openai':
      config.openai = {
        apiKey: buildSecretValueSource(
          'apiKey',
          formValues.secret,
          originalSecretRefs,
        ),
        // Non-null: the schema requires either a selected configuration or a
        // preserved baseUrlMode.literalUrl for this provider, so one of the
        // two branches in buildBaseUrlValueSource always returns a value.
        baseUrl: buildBaseUrlValueSource(formValues.baseUrl, baseUrlMode)!,
        ...headersConfig,
      };
      return config;
    case 'azure': {
      const azureConfig: Record<string, unknown> = {
        baseUrl: buildBaseUrlValueSource(formValues.baseUrl, baseUrlMode)!,
        ...(formValues.azureApiVersion && {
          apiVersion: { value: formValues.azureApiVersion },
        }),
        ...headersConfig,
      };
      if (formValues.azureAuthMethod === 'apiKey') {
        azureConfig.auth = {
          apiKey: buildSecretValueSource(
            'apiKey',
            formValues.secret,
            originalSecretRefs,
          ),
        };
      } else if (formValues.azureAuthMethod === 'managedIdentity') {
        azureConfig.auth = {
          managedIdentity: formValues.azureClientId
            ? { clientId: { value: formValues.azureClientId } }
            : {},
        };
      } else if (formValues.azureAuthMethod === 'workloadIdentity') {
        azureConfig.auth = {
          workloadIdentity: {
            clientId: { value: formValues.azureClientId },
            tenantId: { value: formValues.azureTenantId },
          },
        };
      }
      (config as Record<string, unknown>).azure = azureConfig;
      return config;
    }
    case 'bedrock': {
      const bedrockBaseUrl = buildBaseUrlValueSource(
        formValues.baseUrl,
        baseUrlMode,
      );
      const bedrockConfig: Record<string, unknown> = {
        ...(bedrockBaseUrl && { baseUrl: bedrockBaseUrl }),
        ...(formValues.region && { region: formValues.region }),
        ...(formValues.modelARN && { modelArn: formValues.modelARN }),
      };
      if (formValues.bedrockAuthMethod === 'apiKey') {
        bedrockConfig.apiKey = buildSecretValueSource(
          'bedrockApiKey',
          formValues.bedrockApiKeySecretName,
          originalSecretRefs,
        );
      } else {
        bedrockConfig.accessKeyId = buildSecretValueSource(
          'bedrockAccessKeyId',
          formValues.bedrockAccessKeyIdSecretName,
          originalSecretRefs,
        );
        bedrockConfig.secretAccessKey = buildSecretValueSource(
          'bedrockSecretAccessKey',
          formValues.bedrockSecretAccessKeySecretName,
          originalSecretRefs,
        );
      }
      (config as Record<string, unknown>).bedrock = bedrockConfig;
      return config;
    }
    case 'anthropic':
      (config as Record<string, unknown>).anthropic = {
        apiKey: buildSecretValueSource(
          'apiKey',
          formValues.secret,
          originalSecretRefs,
        ),
        baseUrl: buildBaseUrlValueSource(formValues.baseUrl, baseUrlMode)!,
        ...(formValues.anthropicVersion && {
          version: { value: formValues.anthropicVersion },
        }),
        ...headersConfig,
      };
      return config;
  }
}

export function createModelUpdateConfig(
  formValues: FormValues,
  baseUrlMode: BaseUrlMode = {},
  headers: AgentHeader[] = [],
  originalSecretRefs: SecretKeyRefs = {},
): ModelUpdateRequest['config'] {
  return createConfig(formValues, baseUrlMode, headers, originalSecretRefs);
}

export function getResetValues(currentFormValues: FormValues): FormValues {
  switch (currentFormValues.provider) {
    case 'openai':
      return {
        name: currentFormValues.name,
        provider: currentFormValues.provider,
        model: currentFormValues.model,
        secret: currentFormValues.secret ?? '',
        baseUrl: currentFormValues.baseUrl ?? '',
      };
    case 'azure':
      return {
        name: currentFormValues.name,
        provider: currentFormValues.provider,
        model: currentFormValues.model,
        azureAuthMethod: currentFormValues.azureAuthMethod ?? 'apiKey',
        secret: currentFormValues.secret ?? '',
        baseUrl: currentFormValues.baseUrl ?? '',
        azureApiVersion: currentFormValues.azureApiVersion ?? '',
        azureClientId: currentFormValues.azureClientId ?? '',
        azureTenantId: currentFormValues.azureTenantId ?? '',
      };
    case 'bedrock':
      return {
        name: currentFormValues.name,
        provider: currentFormValues.provider,
        model: currentFormValues.model,
        bedrockAuthMethod: currentFormValues.bedrockAuthMethod ?? 'iam',
        bedrockApiKeySecretName: '',
        bedrockAccessKeyIdSecretName: '',
        bedrockSecretAccessKeySecretName: '',
        baseUrl: '',
        region: '',
        modelARN: '',
      };
    case 'anthropic':
      return {
        name: currentFormValues.name,
        provider: currentFormValues.provider,
        model: currentFormValues.model,
        secret: '',
        baseUrl: '',
        anthropicVersion: '',
      };
  }
}

function camelToSnake(s: string): string {
  return s.replace(/([A-Z])/g, '_$1').toLowerCase();
}

function getConfigValue<T = unknown>(
  config: unknown,
  keys: string[],
): T | undefined {
  let current = config;

  for (const key of keys) {
    if (
      current === undefined ||
      current === null ||
      typeof current !== 'object'
    ) {
      return undefined;
    }
    const obj = current as Record<string, unknown>;
    current = obj[key];
    if (current === undefined) {
      current = obj[camelToSnake(key)];
    }
  }

  return current as T;
}

function getSecretKeyRef(
  config: unknown,
  path: string[],
): Partial<SecretKeyRef> | undefined {
  return getConfigValue<Partial<SecretKeyRef>>(config, [
    ...path,
    'valueFrom',
    'secretKeyRef',
  ]);
}

function getSecretRefName(config: unknown, path: string[]): string {
  return getSecretKeyRef(config, path)?.name || '';
}

function getAuthSubKey(
  auth: Record<string, unknown> | undefined,
  camelKey: string,
): unknown {
  if (auth === undefined || auth === null) return undefined;
  return auth[camelKey] ?? auth[camelToSnake(camelKey)];
}

export function getBaseUrlState(
  model: Model,
  provider: string,
): BaseUrlFieldState {
  return mapBaseUrlState(
    getConfigValue<unknown>(model.config, [provider, 'baseUrl']),
  );
}

export function getHeadersForUpdate(model: Model): AgentHeader[] {
  return (
    getConfigValue<AgentHeader[]>(model.config, [model.provider, 'headers']) ??
    []
  );
}

function getBaseUrlConfigurationName(model: Model, provider: string): string {
  const state = getBaseUrlState(model, provider);
  return state.kind === 'configuration' ? state.configurationName : '';
}

const SECRET_REF_PATHS: Record<SecretRefField, string[][]> = {
  apiKey: [
    ['openai', 'apiKey'],
    ['anthropic', 'apiKey'],
    ['azure', 'auth', 'apiKey'],
    ['azure', 'apiKey'],
  ],
  bedrockApiKey: [['bedrock', 'apiKey']],
  bedrockAccessKeyId: [['bedrock', 'accessKeyId']],
  bedrockSecretAccessKey: [['bedrock', 'secretAccessKey']],
};

export function getSecretKeyRefsForUpdate(model: Model): SecretKeyRefs {
  const refs: SecretKeyRefs = {};
  for (const [field, paths] of Object.entries(SECRET_REF_PATHS) as [
    SecretRefField,
    string[][],
  ][]) {
    for (const path of paths) {
      if (path[0] !== model.provider) continue;
      const ref = getSecretKeyRef(model.config, path);
      if (ref?.name && ref.key) {
        refs[field] = { name: ref.name, key: ref.key };
        break;
      }
    }
  }
  return refs;
}

export function getDefaultValuesForUpdate(model: Model): FormValues {
  switch (model.provider) {
    case 'openai':
      return {
        name: model.name,
        provider: model.provider,
        model: model.model,
        secret: getSecretRefName(model.config, ['openai', 'apiKey']),
        baseUrl: getBaseUrlConfigurationName(model, 'openai'),
      };
    case 'azure': {
      const auth = getConfigValue<Record<string, unknown>>(model.config, [
        'azure',
        'auth',
      ]);
      let azureAuthMethod: 'apiKey' | 'managedIdentity' | 'workloadIdentity' =
        'apiKey';
      let secret = '';
      let azureClientId = '';
      let azureTenantId = '';
      const hasManagedIdentity =
        getAuthSubKey(auth, 'managedIdentity') !== undefined &&
        getAuthSubKey(auth, 'managedIdentity') !== null;
      const hasWorkloadIdentity =
        getAuthSubKey(auth, 'workloadIdentity') !== undefined &&
        getAuthSubKey(auth, 'workloadIdentity') !== null;
      const hasAuthApiKey =
        getAuthSubKey(auth, 'apiKey') !== undefined &&
        getAuthSubKey(auth, 'apiKey') !== null;
      const topLevelApiKeyValue = getConfigValue<string>(model.config, [
        'azure',
        'apiKey',
        'value',
      ]);
      const isPlaceholderApiKey =
        topLevelApiKeyValue === '' || topLevelApiKeyValue === undefined;
      if (hasManagedIdentity) {
        azureAuthMethod = 'managedIdentity';
        azureClientId =
          getConfigValue<string>(model.config, [
            'azure',
            'auth',
            'managedIdentity',
            'clientId',
            'value',
          ]) || '';
      } else if (hasWorkloadIdentity) {
        azureAuthMethod = 'workloadIdentity';
        azureClientId =
          getConfigValue<string>(model.config, [
            'azure',
            'auth',
            'workloadIdentity',
            'clientId',
            'value',
          ]) || '';
        azureTenantId =
          getConfigValue<string>(model.config, [
            'azure',
            'auth',
            'workloadIdentity',
            'tenantId',
            'value',
          ]) || '';
      } else if (hasAuthApiKey) {
        azureAuthMethod = 'apiKey';
        secret = getSecretRefName(model.config, ['azure', 'auth', 'apiKey']);
      } else if (isPlaceholderApiKey) {
        azureAuthMethod = 'managedIdentity';
      } else {
        secret = getSecretRefName(model.config, ['azure', 'apiKey']);
      }
      return {
        name: model.name,
        provider: model.provider,
        model: model.model,
        azureAuthMethod,
        secret,
        baseUrl: getBaseUrlConfigurationName(model, 'azure'),
        azureApiVersion:
          getConfigValue<string>(model.config, [
            'azure',
            'apiVersion',
            'value',
          ]) || '',
        azureClientId,
        azureTenantId,
      };
    }
    case 'bedrock': {
      const bedrockApiKeySecretName = getSecretRefName(model.config, [
        'bedrock',
        'apiKey',
      ]);
      const bedrockAuthMethod: 'apiKey' | 'iam' = bedrockApiKeySecretName
        ? 'apiKey'
        : 'iam';
      return {
        name: model.name,
        provider: model.provider,
        model: model.model,
        bedrockAuthMethod,
        bedrockApiKeySecretName,
        bedrockAccessKeyIdSecretName: getSecretRefName(model.config, [
          'bedrock',
          'accessKeyId',
        ]),
        bedrockSecretAccessKeySecretName: getSecretRefName(model.config, [
          'bedrock',
          'secretAccessKey',
        ]),
        baseUrl: getBaseUrlConfigurationName(model, 'bedrock'),
        region:
          getConfigValue<string>(model.config, [
            'bedrock',
            'region',
            'value',
          ]) || '',
        modelARN:
          getConfigValue<string>(model.config, [
            'bedrock',
            'modelArn',
            'value',
          ]) || '',
      };
    }
    case 'anthropic':
      return {
        name: model.name,
        provider: model.provider as 'anthropic',
        model: model.model,
        secret: getSecretRefName(model.config, ['anthropic', 'apiKey']),
        baseUrl: getBaseUrlConfigurationName(model, 'anthropic'),
        anthropicVersion:
          getConfigValue<string>(model.config, [
            'anthropic',
            'version',
            'value',
          ]) || '',
      };
  }
}
