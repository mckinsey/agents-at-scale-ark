import { trackEvent } from '@/lib/analytics/singleton';
import { APIError, apiClient } from '@/lib/api/client';
import type { components } from '@/lib/api/generated/types';
import { type ListPage, fetchAllPages, fetchPage } from '@/lib/api/pagination';

// Use the generated types from OpenAPI
export type AgentResponse = components['schemas']['AgentResponse'];
export type AgentDetailResponse = components['schemas']['AgentDetailResponse'];
export type AgentListResponse = components['schemas']['AgentListResponse'];
export type AgentCreateRequest = components['schemas']['AgentCreateRequest'];
export type AgentUpdateRequest = components['schemas']['AgentUpdateRequest'];
export type AgentHeader = components['schemas']['AgentHeader'];
export type AgentOverride = components['schemas']['AgentOverride'];

// Approval configuration for human-in-the-loop tool execution
export type ToolApprovalConfig = components['schemas']['ToolApprovalConfig'];

// AgentTool interface to match the API response structure
export interface AgentTool {
  type: string;
  name?: string | null;
  approval?: ToolApprovalConfig | null;
  labelSelector?: {
    matchLabels?: Record<string, string> | null;
    matchExpressions?: Array<{
      key: string;
      operator: string;
      values?: string[] | null;
    }> | null;
  } | null;
}

// Interface for skill objects based on a2a-enhanced-agent.yaml
export interface Skill {
  id: string;
  name: string;
  description?: string | null;
  tags?: string[] | null;
}

// Extended AgentDetailResponse with A2A properties
export type AgentDetailResponseWithA2A = AgentDetailResponse & {
  // A2A properties are now part of the base AgentDetailResponse schema
};

// For UI compatibility, we'll map the API response to include an id field
export type Agent = AgentDetailResponseWithA2A & { id: string };

// List-response shape, no detail-only fields (#2581)
export type AgentListItem = AgentResponse & { id: string };

type AgentListView = 'summary' | 'with-tools';

async function fetchAgentList(
  namespace: string,
  view: AgentListView,
): Promise<AgentListItem[]> {
  const items = await fetchAllPages<AgentResponse>(`/api/v1/agents`, {
    namespace,
    view,
  });

  return items.map(item => ({ ...item, id: item.name }));
}

// CRUD Operations
export const agentsService = {
  async list(namespace: string): Promise<AgentListItem[]> {
    return fetchAgentList(namespace, 'summary');
  },

  async listWithTools(namespace: string): Promise<AgentListItem[]> {
    return fetchAgentList(namespace, 'with-tools');
  },

  async listPage(
    namespace: string,
    continueToken: string | null,
  ): Promise<ListPage<AgentListItem>> {
    const page = await fetchPage<AgentResponse>(
      `/api/v1/agents`,
      { namespace, view: 'summary' },
      continueToken,
    );
    return {
      ...page,
      items: page.items.map(item => ({ ...item, id: item.name })),
    };
  },

  // Get a single agent by name
  async getByName(namespace: string, name: string): Promise<Agent | null> {
    try {
      const response = await apiClient.get<AgentDetailResponse>(
        `/api/v1/agents/${name}`,
        { params: { namespace } },
      );
      return {
        ...response,
        id: response.name, // Use name as id for UI compatibility
      };
    } catch (error) {
      if (error instanceof APIError && error.status === 404) {
        return null;
      }
      throw error;
    }
  },

  // Get a single agent by ID (for UI compatibility - ID is actually the name)
  async getById(namespace: string, id: number | string): Promise<Agent | null> {
    // Convert numeric ID to string name
    const name = String(id);
    return agentsService.getByName(namespace, name);
  },

  async create(namespace: string, agent: AgentCreateRequest): Promise<Agent> {
    const response = await apiClient.post<AgentDetailResponse>(
      `/api/v1/agents`,
      agent,
      { params: { namespace } },
    );

    trackEvent({
      name: 'agent_created',
      properties: {
        agentName: response.name,
        hasTools: (agent.tools?.length ?? 0) > 0,
        toolCount: agent.tools?.length ?? 0,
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
    updates: AgentUpdateRequest,
  ): Promise<Agent | null> {
    try {
      const response = await apiClient.put<AgentDetailResponse>(
        `/api/v1/agents/${name}`,
        updates,
        { params: { namespace } },
      );

      trackEvent({
        name: 'agent_updated',
        properties: {
          agentName: response.name,
        },
      });

      return {
        ...response,
        id: response.name,
      };
    } catch (error) {
      if (error instanceof APIError && error.status === 404) {
        return null;
      }
      throw error;
    }
  },

  // Update by ID (for UI compatibility)
  async updateById(
    namespace: string,
    id: number | string,
    updates: AgentUpdateRequest,
  ): Promise<Agent | null> {
    const name = String(id);
    return agentsService.update(namespace, name, updates);
  },

  async delete(namespace: string, name: string): Promise<boolean> {
    try {
      await apiClient.delete(`/api/v1/agents/${name}`, {
        params: { namespace },
      });

      trackEvent({
        name: 'agent_deleted',
        properties: {
          agentName: name,
        },
      });

      return true;
    } catch (error) {
      if (error instanceof APIError && error.status === 404) {
        return false;
      }
      throw error;
    }
  },

  // Delete by ID (for UI compatibility)
  async deleteById(namespace: string, id: number | string): Promise<boolean> {
    const name = String(id);
    return agentsService.delete(namespace, name);
  },

  async getRawResource(
    namespace: string,
    name: string,
  ): Promise<Record<string, unknown>> {
    return apiClient.get<Record<string, unknown>>(
      `/api/v1/resources/apis/ark.mckinsey.com/v1alpha1/Agent/${name}`,
      { params: { namespace } },
    );
  },
};
