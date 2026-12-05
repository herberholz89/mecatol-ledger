import { canMoveInto, type MovePreview } from '@mecatol/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router';
import { ApiError, fetchGroup, moveIn, previewMoveIn } from '../api.js';
import { DuplicateGames } from '../components/DuplicateGames.js';
import { buttonClass, FormError, inputClass } from '../components/form.js';
import { MovePreviewPanel, pick, PlayerMappingTable, toMoves, useMappingState } from '../components/PlayerMapping.js';
import { queryKeys, usePlayerList } from '../queries.js';
import { useGroups } from '../useGroups.js';
import { useMe } from '../useMe.js';
import { NotFoundPage } from './NotFoundPage.js';

/** Move players from a group you own (usually your personal one) into this group, with their games. */
export function MoveInPage() {
  const id = Number(useParams().id);
  const valid = Number.isSafeInteger(id) && id > 0;
  const me = useMe();
  const { groups, roleIn, loading } = useGroups();
  const group = useQuery({ queryKey: queryKeys.group(id), queryFn: () => fetchGroup(id), enabled: valid });
  const [done, setDone] = useState<MovePreview | null>(null);

  if (!valid || (group.error instanceof ApiError && group.error.status === 404)) return <NotFoundPage />;
  if (me.isPending || loading || group.isPending) return <p>Loading…</p>;
  if (!me.data) return <Navigate to={`/signin?next=/groups/${id}/move-in`} replace />;
  if (group.isError) return <FormError message={group.error.message} />;

  const target = group.data;
  const sources = groups.filter((g) => g.id !== id && g.role === 'owner');
  const header = (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold break-words">Move players into {target.name}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Bring players over from a group you own, such as your personal roster. Match each one to the same person in {target.name}, or add them as
        a new player. Their games come along when all of a game&apos;s players move. Players merged into an existing player are deleted from
        the old group.
      </p>
      <Link to={`/groups/${id}`} className="text-sm text-indigo-600 hover:underline dark:text-indigo-400">
        ← Back to {target.name}
      </Link>
    </div>
  );

  if (done) {
    return (
      <section className="max-w-3xl space-y-6">
        {header}
        <p role="status" className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
          Done: {done.merged} merged, {done.added} added, {done.games} {done.games === 1 ? 'game' : 'games'} moved.
        </p>
        <section className="space-y-3">
          <h2 className="text-lg font-medium">Possible duplicate games</h2>
          <DuplicateGames groupId={id} showEmpty />
        </section>
        <button type="button" className={buttonClass} onClick={() => setDone(null)}>
          Move more players
        </button>
      </section>
    );
  }

  if (!roleIn(id) && me.data.role !== 'admin') {
    return (
      <section className="max-w-3xl space-y-6">
        {header}
        <FormError message="Join this group before moving players into it." />
      </section>
    );
  }
  if (sources.length === 0) {
    return (
      <section className="max-w-3xl space-y-6">
        {header}
        <p className="text-sm text-slate-600 dark:text-slate-400">You don&apos;t own another group to move players from.</p>
      </section>
    );
  }
  return (
    <section className="max-w-3xl space-y-6">
      {header}
      <MoveInForm key={sources.map((s) => s.id).join()} targetId={id} targetName={target.name} sources={sources} onDone={setDone} />
    </section>
  );
}

function MoveInForm(props: {
  targetId: number;
  targetName: string;
  sources: readonly { id: number; name: string }[];
  onDone: (result: MovePreview) => void;
}) {
  const { targetId, targetName } = props;
  const me = useMe();
  const { roleIn } = useGroups();
  const queryClient = useQueryClient();
  const [sourceId, setSourceId] = useState(() => props.sources[0]?.id ?? 0);
  const [state, change, reset] = useMappingState();
  const source = usePlayerList({ groupId: sourceId }, sourceId > 0);
  const target = usePlayerList({ groupId: targetId });
  const sourceName = props.sources.find((s) => s.id === sourceId)?.name ?? 'the other group';

  const mappings = source.data && target.data ? toMoves(state, source.data, target.data, false) : [];
  const body = { sourceGroupId: sourceId, mappings };
  const preview = useQuery({
    queryKey: queryKeys.movePreview('move-in', targetId, body),
    queryFn: () => previewMoveIn(targetId, body),
    enabled: mappings.length > 0,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
  });
  const shown = mappings.length > 0 ? preview.data : undefined;

  const move = useMutation({
    mutationFn: () => moveIn(targetId, body),
    onSuccess: async (result) => {
      reset();
      props.onDone(result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.allPlayers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.games }),
        queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
      ]);
    },
  });

  const blocked = !shown || shown.problems.length > 0 || shown.blocking.length > 0 || preview.isFetching;
  const allowed = canMoveInto(me.data, roleIn(targetId), roleIn(sourceId));
  return (
    <div className="space-y-6">
      <label className="block max-w-md space-y-1">
        <span className="text-sm font-medium">Move players from</span>
        <select
          className={inputClass}
          value={sourceId}
          onChange={(e) => {
            setSourceId(Number(e.target.value));
            reset();
          }}
        >
          {props.sources.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </label>

      <FormError message={source.error?.message ?? target.error?.message ?? null} />
      {source.data && target.data ? (
        <PlayerMappingTable
          source={source.data}
          target={target.data}
          targetName={targetName}
          state={state}
          onChange={change}
          pickable
          preview={shown}
        />
      ) : (
        <p className="text-sm text-slate-500">Loading players…</p>
      )}

      <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
        <h2 className="text-lg font-medium">What moves</h2>
        <MovePreviewPanel
          preview={shown}
          error={preview.error?.message ?? null}
          loading={preview.isFetching}
          onPick={(ids) => change((s) => pick(s, ids, true))}
        />
        <FormError message={move.error?.message ?? null} />
        <button
          type="button"
          className={buttonClass}
          disabled={blocked || move.isPending || !allowed}
          onClick={() => {
            const question = `Move ${mappings.length} ${mappings.length === 1 ? 'player' : 'players'} from ${sourceName} into ${targetName}? Their games move too. This can't be undone here.`;
            if (window.confirm(question)) move.mutate();
          }}
        >
          {move.isPending ? 'Moving…' : `Move ${mappings.length} ${mappings.length === 1 ? 'player' : 'players'}`}
        </button>
      </section>
    </div>
  );
}
