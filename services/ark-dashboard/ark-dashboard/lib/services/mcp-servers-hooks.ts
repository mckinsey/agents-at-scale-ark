import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { toast } from '@/components/ui/sonner';
import { usePagedList } from '@/lib/hooks/use-paged-list';
import { useNamespace } from '@/providers/NamespaceProvider';

import {
  type LogoutAuthOptions,
  type StartAuthOptions,
  mcpServersService,
} from './mcp-servers';

export const GET_ALL_MCP_SERVERS_QUERY_KEY = 'get-all-mcp-servers';
export const GET_MCP_SERVER_QUERY_KEY = 'get-mcp-server';
export const DELETE_MCP_SERVER_MUTATION_KEY = 'delete-mcp-server';

// MCP server status is controller-driven and can change in either direction at
// any time (token expiry, recovery, the server going down). There is no
// terminal state to stop at, so poll while the page is open to pick up changes
// without a reload.
const MCP_SERVERS_POLL_INTERVAL_MS = 5000;

export const usePagedMcpServers = () =>
  usePagedList(GET_ALL_MCP_SERVERS_QUERY_KEY, mcpServersService.listPage, {
    refetchInterval: MCP_SERVERS_POLL_INTERVAL_MS,
  });

export const useGetAllMcpServers = () => {
  const { namespace } = useNamespace();

  return useQuery({
    queryKey: [GET_ALL_MCP_SERVERS_QUERY_KEY, namespace],
    queryFn: () => mcpServersService.getAll(namespace),
    enabled: Boolean(namespace),
    refetchInterval: MCP_SERVERS_POLL_INTERVAL_MS,
  });
};

export const useGetMcpServerByName = (name: string) => {
  const { namespace } = useNamespace();

  return useQuery({
    queryKey: [GET_MCP_SERVER_QUERY_KEY, name, namespace],
    queryFn: () => mcpServersService.get(namespace, name),
    enabled: Boolean(name && namespace),
  });
};

type UseDeleteMcpServerProps = {
  onSuccess?: () => void;
};

export const useDeleteMcpServer = (props?: UseDeleteMcpServerProps) => {
  const queryClient = useQueryClient();
  const { namespace } = useNamespace();

  return useMutation({
    mutationKey: [DELETE_MCP_SERVER_MUTATION_KEY],
    mutationFn: (id: string) => mcpServersService.delete(namespace, id),
    onSuccess: () => {
      toast.success('MCP Server deleted successfully');
      props?.onSuccess?.();
    },
    onError: error => {
      toast.error('Failed to delete MCP Server', {
        description:
          error instanceof Error
            ? error.message
            : 'An unexpected error occurred',
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: [GET_ALL_MCP_SERVERS_QUERY_KEY],
      });
    },
  });
};

export const useStartMcpAuth = () => {
  return useMutation({
    mutationFn: ({
      name,
      options,
    }: {
      name: string;
      options: StartAuthOptions;
    }) => mcpServersService.startAuth(name, options),
  });
};

export const useLogoutMcpAuth = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      name,
      options,
    }: {
      name: string;
      options: LogoutAuthOptions;
    }) => mcpServersService.logoutAuth(name, options),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: [GET_ALL_MCP_SERVERS_QUERY_KEY],
      });
    },
  });
};
