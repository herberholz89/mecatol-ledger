import { canDeleteGame, type GameSummary } from '@mecatol/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { deleteGame, fetchDuplicateGames } from '../api.js';
import { formatDate } from '../format.js';
import { queryKeys } from '../queries.js';
import { useGroups } from '../useGroups.js';
import { useMe } from '../useMe.js';
import { FormError, smallButtonClass } from './form.js';

/**
 * Games in a group that look logged twice: same date (or both undated) and the same seats. Each copy
 * can be deleted by whoever may delete that game. For members and admins.
 */
export function DuplicateGames({ groupId, showEmpty = false }: { groupId: number; showEmpty?: boolean }) {
  const sets = useQuery({ queryKey: queryKeys.duplicateGames(groupId), queryFn: () => fetchDuplicateGames(groupId) });
  if (sets.isError) return <FormError message={sets.error.message} />;
  if (!sets.data) return null;
  if (sets.data.length === 0) {
    return showEmpty ? <p className="text-sm text-slate-500">No games look logged twice.</p> : null;
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        These games have the same date and the same players, factions and points, so they may be one game logged twice. Delete the extra copies.
      </p>
      <ul className="space-y-3">
        {sets.data.map((set) => (
          <li key={set.games.map((g) => g.id).join()} className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
            <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-900">
              {set.games.map((g) => (
                <DuplicateRow key={g.id} groupId={groupId} game={g} />
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DuplicateRow({ groupId, game }: { groupId: number; game: GameSummary }) {
  const me = useMe();
  const { roleIn } = useGroups();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => deleteGame(game.id),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.games }),
        queryClient.invalidateQueries({ queryKey: queryKeys.group(groupId) }),
      ]),
  });
  const canDelete = canDeleteGame(me.data, roleIn(groupId), game.createdBy.id);
  return (
    <li className="space-y-1 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link to={`/games/${game.id}`} className="text-indigo-600 hover:underline dark:text-indigo-400">
          {formatDate(game.playedOn)}
        </Link>
        <span className="flex-1">
          {game.winner.player.name} won with {game.winner.faction.name}, {game.winner.points}/{game.vpTarget}
        </span>
        <span className="text-xs text-slate-500">
          logged by {game.createdBy.displayName ?? 'someone'} on {new Date(game.createdAt).toLocaleDateString()}
        </span>
        {canDelete && (
          <button
            type="button"
            className={smallButtonClass}
            disabled={remove.isPending}
            onClick={() => {
              if (window.confirm('Delete this copy of the game? This cannot be undone.')) remove.mutate();
            }}
          >
            {remove.isPending ? 'Deleting…' : 'Delete this copy'}
          </button>
        )}
      </div>
      <FormError message={remove.error?.message ?? null} />
    </li>
  );
}
