import { canEditGame, type GameInput } from '@mecatol/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { createGame, fetchGame, updateGame } from '../api.js';
import { FormError } from '../components/form.js';
import { GameForm } from '../components/GameForm.js';
import { queryKeys, useFactions, usePlayerList } from '../queries.js';
import { useGroups } from '../useGroups.js';
import { useMe } from '../useMe.js';

/** `/games/new` and `/games/:id/edit`. */
export function GameFormPage() {
  const params = useParams();
  const editId = params.id ? Number(params.id) : undefined;
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useMe();
  const { groups, selected, roleIn, loading: groupsLoading, error: groupsError } = useGroups();
  const game = useQuery({
    queryKey: queryKeys.game(editId ?? 0),
    queryFn: () => fetchGame(editId ?? 0),
    enabled: editId !== undefined,
  });
  // Seats come from the game's group: the selected one for a new game.
  const group = editId === undefined ? selected : game.data?.group;
  const players = usePlayerList(group ? { groupId: group.id } : {}, !!group);
  const factions = useFactions();

  if (me.isPending) return <p>Loading…</p>;
  if (!me.data) return <Navigate to={`/signin?next=${encodeURIComponent(location.pathname)}`} replace />;
  if (editId !== undefined && game.isError) return <FormError message={game.error.message} />;
  if (groupsLoading) return <p>Loading…</p>;
  const error = groupsError ?? players.error ?? factions.error;
  if (error) return <FormError message={error.message} />;
  if (editId !== undefined && game.data && !canEditGame(me.data, roleIn(group?.id))) {
    return <FormError message="Only members of this game's group or an admin can edit it." />;
  }
  if (game.data && !group) return <FormError message="This game isn't in a group yet, so it can't be edited." />;
  if (!players.data || !factions.data || (editId !== undefined && !game.data) || !group) return <p>Loading…</p>;

  const groupId = group.id;
  async function save(input: GameInput) {
    const saved = editId === undefined ? await createGame({ ...input, groupId }) : await updateGame(editId, input);
    queryClient.setQueryData(queryKeys.game(saved.id), saved);
    await queryClient.invalidateQueries({ queryKey: queryKeys.games });
    await navigate(`/games/${saved.id}`);
  }

  const isMember = roleIn(groupId) !== undefined;
  return (
    <section className="max-w-2xl space-y-6">
      <div>
        <Link to={editId === undefined ? '/games' : `/games/${editId}`} className="text-sm text-slate-500 hover:underline">
          ← {editId === undefined ? 'Games' : 'Back to game'}
        </Link>
        <h1 className="text-2xl font-semibold">{editId === undefined ? 'Log a game' : 'Edit game'}</h1>
        {isMember && groups.length > 1 && <p className="mt-1 text-sm text-slate-500">In {group.name}</p>}
        {!isMember && (
          <p className="mt-1 text-sm text-slate-500">Editing a game in {group.name} as admin. Players come from that group.</p>
        )}
      </div>
      {players.data.length < 2 && isMember && (
        <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {groups.length > 1 ? group.name : 'Your roster'} has {players.data.length === 0 ? 'no players' : 'one player'} yet. Add the people you played with below.
        </p>
      )}
      <GameForm
        // Switching groups starts a new game over: its seats hold the other group's players.
        key={game.data?.updatedAt ?? `new-${groupId}`}
        groupId={groupId}
        initial={game.data}
        players={players.data}
        factions={factions.data}
        canAddPlayers={isMember}
        submitLabel={editId === undefined ? 'Save game' : 'Save changes'}
        onSubmit={save}
      />
    </section>
  );
}
