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
export type TeamResponse = components['schemas']['TeamResponse'];
export type TeamDetailResponse = components['schemas']['TeamDetailResponse'];
export type TeamListResponse = components['schemas']['TeamListResponse'];
export type TeamCreateRequest = components['schemas']['TeamCreateRequest'];
export type TeamUpdateRequest = components['schemas']['TeamUpdateRequest'];
export type TeamMember = components['schemas']['TeamMember'];

// For UI compatibility, we'll map the API response to include an id field
export type Team = TeamDetailResponse & { id: string };

// List-response shape, no detail-only fields (#3108)
export type TeamListItem = TeamResponse & { id: string };

// CRUD Operations
export const teamsService = {
  async list(namespace: string): Promise<TeamListItem[]> {
    const items = await fetchAllPages<TeamResponse>(`/api/v1/teams`, {
      namespace,
    });

    return items.map(item => ({ ...item, id: item.name }));
  },

  async listPage(
    namespace: string,
    continueToken: string | null,
  ): Promise<ListPage<TeamListItem>> {
    const page = await fetchPage<TeamResponse>(
      `/api/v1/teams`,
      { namespace },
      continueToken,
    );
    return {
      ...page,
      items: page.items.map(item => ({ ...item, id: item.name })),
    };
  },

  // Get a single team by name
  async getByName(namespace: string, name: string): Promise<Team | null> {
    try {
      const response = await apiClient.get<TeamDetailResponse>(
        `/api/v1/teams/${name}`,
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

  // Get a single team by ID (for UI compatibility - ID is actually the name)
  async getById(namespace: string, id: number | string): Promise<Team | null> {
    // Convert numeric ID to string name
    const name = String(id);
    return teamsService.getByName(namespace, name);
  },

  async create(namespace: string, team: TeamCreateRequest): Promise<Team> {
    const response = await apiClient.post<TeamDetailResponse>(
      `/api/v1/teams`,
      team,
      { params: { namespace } },
    );

    trackEvent({
      name: 'team_created',
      properties: {
        teamName: response.name,
        memberCount: team.members?.length ?? 0,
        strategy: team.strategy,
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
    updates: TeamUpdateRequest,
  ): Promise<Team | null> {
    try {
      const response = await apiClient.put<TeamDetailResponse>(
        `/api/v1/teams/${name}`,
        updates,
        { params: { namespace } },
      );

      trackEvent({
        name: 'team_updated',
        properties: {
          teamName: response.name,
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
    updates: TeamUpdateRequest,
  ): Promise<Team | null> {
    const name = String(id);
    return teamsService.update(namespace, name, updates);
  },

  async delete(namespace: string, name: string): Promise<boolean> {
    try {
      await apiClient.delete(`/api/v1/teams/${name}`, {
        params: { namespace },
      });

      trackEvent({
        name: 'team_deleted',
        properties: {
          teamName: name,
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
    return teamsService.delete(namespace, name);
  },

  async getRawResource(
    namespace: string,
    name: string,
  ): Promise<Record<string, unknown>> {
    return apiClient.get<Record<string, unknown>>(
      `/api/v1/resources/apis/ark.mckinsey.com/v1alpha1/Team/${name}`,
      { params: { namespace } },
    );
  },
};
