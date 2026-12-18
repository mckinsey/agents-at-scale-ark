import { trackEvent } from '@/lib/analytics/singleton';
import { apiClient } from '@/lib/api/client';
import type { components } from '@/lib/api/generated/types';
import { type ListPage, fetchAllPages, fetchPage } from '@/lib/api/pagination';

// Helper type for axios errors
interface AxiosError extends Error {
  response?: {
    status: number;
  };
}

// Use the generated types from OpenAPI
export type ModelResponse = components['schemas']['ModelResponse'];
export type ModelDetailResponse = components['schemas']['ModelDetailResponse'];
export type ModelListResponse = components['schemas']['ModelListResponse'];
export type ModelCreateRequest = components['schemas']['ModelCreateRequest'];
export type ModelUpdateRequest = components['schemas']['ModelUpdateRequest'];

// For UI compatibility, we'll map the API response to include an id field
export type Model = ModelDetailResponse & { id: string };

// List-response shape, no detail-only fields (#2581)
export type ModelListItem = ModelResponse & { id: string };

type ModelListView = 'summary' | 'with-secrets';

async function fetchModelList(
  namespace: string,
  view: ModelListView,
): Promise<ModelListItem[]> {
  const items = await fetchAllPages<ModelResponse>(`/api/v1/models`, {
    namespace,
    view,
  });

  return items.map(item => ({ ...item, id: item.name }));
}

// CRUD Operations
export const modelsService = {
  async list(namespace: string): Promise<ModelListItem[]> {
    return fetchModelList(namespace, 'summary');
  },

  async listWithSecrets(namespace: string): Promise<ModelListItem[]> {
    return fetchModelList(namespace, 'with-secrets');
  },

  async listPage(
    namespace: string,
    continueToken: string | null,
  ): Promise<ListPage<ModelListItem>> {
    const page = await fetchPage<ModelResponse>(
      `/api/v1/models`,
      { namespace, view: 'summary' },
      continueToken,
    );
    return {
      ...page,
      items: page.items.map(item => ({ ...item, id: item.name })),
    };
  },

  // Get a single model by name
  async getByName(namespace: string, name: string): Promise<Model | null> {
    try {
      const response = await apiClient.get<ModelDetailResponse>(
        `/api/v1/models/${name}`,
        { params: { namespace } },
      );
      return {
        ...response,
        id: response.name, // Use name as id for UI compatibility
      };
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  },

  // Get a single model by ID (for UI compatibility - ID is actually the name)
  async getById(namespace: string, id: number | string): Promise<Model | null> {
    // Convert numeric ID to string name
    const name = String(id);
    return modelsService.getByName(namespace, name);
  },

  async create(namespace: string, model: ModelCreateRequest): Promise<Model> {
    const response = await apiClient.post<ModelDetailResponse>(
      `/api/v1/models`,
      model,
      { params: { namespace } },
    );

    trackEvent({
      name: 'model_created',
      properties: {
        modelName: response.name,
        modelProvider: model.provider,
      },
    });

    return {
      ...response,
      id: response.name,
    };
  },

  async update(
    namespace: string,
    name: string,
    updates: ModelUpdateRequest,
  ): Promise<Model | null> {
    try {
      const response = await apiClient.put<ModelDetailResponse>(
        `/api/v1/models/${name}`,
        updates,
        { params: { namespace } },
      );

      trackEvent({
        name: 'model_updated',
        properties: {
          modelName: response.name,
        },
      });

      return {
        ...response,
        id: response.name,
      };
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return null;
      }
      throw error;
    }
  },

  // Update by ID (for UI compatibility)
  async updateById(
    namespace: string,
    id: number | string,
    updates: ModelUpdateRequest,
  ): Promise<Model | null> {
    const name = String(id);
    return modelsService.update(namespace, name, updates);
  },

  async delete(namespace: string, name: string): Promise<boolean> {
    try {
      await apiClient.delete(`/api/v1/models/${name}`, {
        params: { namespace },
      });

      trackEvent({
        name: 'model_deleted',
        properties: {
          modelName: name,
        },
      });

      return true;
    } catch (error) {
      if ((error as AxiosError).response?.status === 404) {
        return false;
      }
      throw error;
    }
  },

  // Delete by ID (for UI compatibility)
  async deleteById(namespace: string, id: number | string): Promise<boolean> {
    const name = String(id);
    return modelsService.delete(namespace, name);
  },
};
