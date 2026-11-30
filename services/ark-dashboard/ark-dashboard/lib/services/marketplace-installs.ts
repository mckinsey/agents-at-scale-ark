import { apiClient } from '@/lib/api/client';
import { APIError } from '@/lib/api/errors';
import type { components } from '@/lib/api/generated/types';

export type MarketplaceInstallCapability =
  components['schemas']['MarketplaceInstallCapability'];
export type MarketplaceInstallCapabilityReason = NonNullable<
  MarketplaceInstallCapability['reason']
>;
export type MarketplaceInstallRecord =
  components['schemas']['MarketplaceInstallRecord'];
export type MarketplaceInstallRecordState = MarketplaceInstallRecord['state'];
export type MarketplaceInstallStage = NonNullable<
  MarketplaceInstallRecord['stage']
>;
export type MarketplaceInstallEvent =
  components['schemas']['MarketplaceInstallEvent'];
export type MarketplaceInstallList =
  components['schemas']['MarketplaceInstallList'];
export type MarketplaceInstallPreview =
  components['schemas']['MarketplaceInstallPreview'];
export type MarketplaceInstallResource =
  components['schemas']['MarketplaceInstallResource'];
export type MarketplaceInstallResourceState =
  MarketplaceInstallResource['state'];
export type MarketplaceInstallErrorBody =
  components['schemas']['MarketplaceInstallError'];
type MarketplaceInstallPreviewRequest =
  components['schemas']['MarketplaceInstallPreviewRequest'];
type MarketplaceInstallRequest =
  components['schemas']['MarketplaceInstallRequest'];

export interface MarketplaceInstallFailure {
  code?: string;
  message: string;
  status?: number;
  record?: MarketplaceInstallRecord;
}

function installsBase(namespace: string): string {
  return `/api/v1/namespaces/${encodeURIComponent(namespace)}/marketplace-installs`;
}

function itemPath(namespace: string, name: string): string {
  return `${installsBase(namespace)}/${encodeURIComponent(name)}`;
}

export const marketplaceInstallsService = {
  async getCapability(
    namespace: string,
  ): Promise<MarketplaceInstallCapability> {
    return apiClient.get<MarketplaceInstallCapability>(
      `${installsBase(namespace)}/capability`,
    );
  },

  async list(namespace: string): Promise<MarketplaceInstallRecord[]> {
    const response = await apiClient.get<MarketplaceInstallList>(
      installsBase(namespace),
    );
    return response.items;
  },

  async get(
    namespace: string,
    name: string,
    source: string,
  ): Promise<MarketplaceInstallRecord> {
    return apiClient.get<MarketplaceInstallRecord>(itemPath(namespace, name), {
      params: { source },
    });
  },

  async preview(
    namespace: string,
    name: string,
    source: string,
  ): Promise<MarketplaceInstallPreview> {
    const body: MarketplaceInstallPreviewRequest = { source };
    return apiClient.post<MarketplaceInstallPreview>(
      `${itemPath(namespace, name)}/preview`,
      body,
    );
  },

  async start(
    namespace: string,
    name: string,
    source: string,
    digest: string,
  ): Promise<MarketplaceInstallRecord> {
    const body: MarketplaceInstallRequest = { source, digest };
    return apiClient.post<MarketplaceInstallRecord>(
      itemPath(namespace, name),
      body,
    );
  },
};

function isErrorBody(data: unknown): data is MarketplaceInstallErrorBody {
  if (typeof data !== 'object' || data === null || !('detail' in data)) {
    return false;
  }
  const { detail } = data;
  return (
    typeof detail === 'object' &&
    detail !== null &&
    'code' in detail &&
    typeof detail.code === 'string' &&
    'message' in detail &&
    typeof detail.message === 'string'
  );
}

function validationMessage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('detail' in data)) {
    return undefined;
  }
  const { detail } = data;
  if (!Array.isArray(detail) || detail.length === 0) {
    return undefined;
  }
  const first: unknown = detail[0];
  if (
    typeof first === 'object' &&
    first !== null &&
    'msg' in first &&
    typeof first.msg === 'string'
  ) {
    return first.msg;
  }
  return undefined;
}

export function installErrorOf(error: unknown): MarketplaceInstallFailure {
  if (error instanceof APIError) {
    if (isErrorBody(error.data)) {
      return {
        code: error.data.detail.code,
        message: error.data.detail.message,
        status: error.status,
        record: error.data.detail.record ?? undefined,
      };
    }
    return {
      message: validationMessage(error.data) ?? error.message,
      status: error.status,
    };
  }
  if (error instanceof Error) {
    return { message: error.message };
  }
  return { message: 'An unexpected error occurred' };
}
