import type { AdminGroup } from '@mecatol/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { Link, Navigate, useNavigate } from 'react-router';
import { fetchAdminGroups, mergeIn, previewMergeIn } from '../api.js';
import { buttonClass, FormError, inputClass } from '../components/form.js';
import { MovePreviewPanel, PlayerMappingTable, toMoves, useMappingState } from '../components/PlayerMapping.js';
import { queryKeys, usePlayerList } from '../queries.js';
import { useMe } from '../useMe.js';

const label = (g: AdminGroup) => {
  const owners = g.owners.map((o) => o ?? 'unnamed').join(', ');
  return `${g.name}${owners ? ` (${owners})` : ''} · ${g.players} players · ${g.games} games`;
};

/** Admins merge one group into another: every player, game and member moves, and the source is deleted. */
export function AdminMergePage() {
  const me = useMe();
  if (me.isPending) return <p>Loading…</p>;
  if (!me.data) return <Navigate to="/signin?next=/admin/groups/merge" replace />;
  if (me.data.role !== 'admin') return <FormError message="This page is for admins." />;
  return (
    <section className="max-w-3xl space-y-6">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">Merge a group into another</h1>
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Moves every player, game and member of one group into another, then deletes the emptied group and its invite links. Match each player
          to the same person in the target group, or add them as a new player. Nobody is asked first; members can leave afterwards.
        </p>
        <Link to="/admin" className="text-sm text-indigo-600 hover:underline dark:text-indigo-400">
          ← Admin
        </Link>
      </div>
      <MergeForm />
    </section>
  );
}

function MergeForm() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const groups = useQuery({ queryKey: queryKeys.adminGroups, queryFn: fetchAdminGroups });
  const [sourceId, setSourceId] = useState(0);
  const [targetId, setTargetId] = useState(0);
  const [keepOwners, setKeepOwners] = useState(false);
  const [state, change, reset] = useMappingState();
  const ready = sourceId > 0 && targetId > 0 && sourceId !== targetId;
  const source = usePlayerList({ groupId: sourceId }, ready);
  const target = usePlayerList({ groupId: targetId }, ready);
  const byId = new Map((groups.data ?? []).map((g) => [g.id, g]));
  const targetName = byId.get(targetId)?.name ?? 'the target group';

  const mappings = source.data && target.data ? toMoves(state, source.data, target.data, true) : [];
  const body = { sourceGroupId: sourceId, mappings, keepOwners };
  const loaded = ready && !!source.data && !!target.data;
  const preview = useQuery({
    queryKey: queryKeys.movePreview('merge-in', targetId, body),
    queryFn: () => previewMergeIn(targetId, body),
    enabled: loaded,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
  });
  const shown = loaded ? preview.data : undefined;

  const merge = useMutation({
    mutationFn: () => mergeIn(targetId, body),
    onSuccess: async () => {
      await navigate(`/groups/${targetId}`);
      queryClient.removeQueries({ queryKey: queryKeys.group(sourceId) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.allPlayers }),
        queryClient.invalidateQueries({ queryKey: queryKeys.games }),
        queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
      ]);
    },
  });

  const pickGroup = (set: (id: number) => void) => (e: ChangeEvent<HTMLSelectElement>) => {
    set(Number(e.target.value));
    reset();
  };
  const blocked = !shown || shown.problems.length > 0 || shown.blocking.length > 0 || preview.isFetching;
  const groupSelect = (value: number, onChange: (e: ChangeEvent<HTMLSelectElement>) => void, text: string) => (
    <label className="block space-y-1">
      <span className="text-sm font-medium">{text}</span>
      <select className={inputClass} value={value} onChange={onChange}>
        <option value={0}>Pick a group…</option>
        {(groups.data ?? []).map((g) => (
          <option key={g.id} value={g.id}>
            {label(g)}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="space-y-6">
      <FormError message={groups.error?.message ?? source.error?.message ?? target.error?.message ?? null} />
      <div className="grid gap-4 sm:grid-cols-2">
        {groupSelect(sourceId, pickGroup(setSourceId), 'Merge this group (it will be deleted)')}
        {groupSelect(targetId, pickGroup(setTargetId), 'Into this group')}
      </div>
      {sourceId > 0 && sourceId === targetId && <FormError message="Pick two different groups." />}
      {ready && (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={keepOwners} onChange={(e) => setKeepOwners(e.target.checked)} />
            Owners of {byId.get(sourceId)?.name ?? 'the merged group'} become owners of {targetName} too (otherwise they join as members)
          </label>
          {source.data && target.data ? (
            <PlayerMappingTable
              source={source.data}
              target={target.data}
              targetName={targetName}
              state={state}
              onChange={change}
              pickable={false}
              preview={shown}
            />
          ) : (
            <p className="text-sm text-slate-500">Loading players…</p>
          )}
          <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
            <h2 className="text-lg font-medium">What moves</h2>
            <MovePreviewPanel preview={shown} error={preview.error?.message ?? null} loading={preview.isFetching} />
            <FormError message={merge.error?.message ?? null} />
            <button
              type="button"
              className={buttonClass}
              disabled={blocked || merge.isPending}
              onClick={() => {
                const from = byId.get(sourceId)?.name ?? 'this group';
                if (window.confirm(`Merge ${from} into ${targetName}? ${from} is deleted afterwards. This can't be undone.`)) merge.mutate();
              }}
            >
              {merge.isPending ? 'Merging…' : 'Merge groups'}
            </button>
          </section>
        </>
      )}
    </div>
  );
}
