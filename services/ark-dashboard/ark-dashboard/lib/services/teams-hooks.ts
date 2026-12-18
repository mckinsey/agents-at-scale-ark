import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { toast } from '@/components/ui/sonner';
import { usePagedList } from '@/lib/hooks/use-paged-list';
import { useNamespace } from '@/providers/NamespaceProvider';

import { getErrorMessage } from './resource-error-message';
import { teamsService } from './teams';

export const GET_ALL_TEAMS_QUERY_KEY = 'get-all-teams';
export const DELETE_TEAM_MUTATION_KEY = 'delete-team';

export const usePagedTeams = () =>
  usePagedList(GET_ALL_TEAMS_QUERY_KEY, teamsService.listPage);

export const useGetAllTeams = () => {
  const { namespace } = useNamespace();

  return useQuery({
    queryKey: [GET_ALL_TEAMS_QUERY_KEY, namespace],
    queryFn: () => teamsService.list(namespace),
    enabled: Boolean(namespace),
  });
};

type UseDeleteTeamProps = {
  onSuccess?: () => void;
};

export const useDeleteTeam = (props?: UseDeleteTeamProps) => {
  const queryClient = useQueryClient();
  const { namespace } = useNamespace();

  return useMutation({
    mutationKey: [DELETE_TEAM_MUTATION_KEY],
    mutationFn: (id: number | string) => teamsService.deleteById(namespace, id),
    onSuccess: () => {
      toast.success('Team deleted successfully');
      props?.onSuccess?.();
    },
    onError: error => {
      toast.error('Failed to delete Team', {
        description: getErrorMessage(error),
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: [GET_ALL_TEAMS_QUERY_KEY] });
    },
  });
};
