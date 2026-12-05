import { defaultMoveTarget, type MovePreview, type PlayerMove, type RosterPlayer } from '@mecatol/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { formatDate } from '../format.js';
import { FormError, inputClass, linkButtonClass } from './form.js';

// The mapping step shared by "Move players into group" and the admin's group merge: each source
// player becomes a player of the target group, or is brought in as a new one.

/** Choices made in the mapping table. A player without an entry gets the default (same name, else new). */
export interface MappingState {
  /** Source player id → target player id, or null for "bring in as new". */
  into: Record<number, number | null>;
  /** Source players left behind (not picked). Everyone starts picked. Ignored where every player moves (group merge). */
  left: Set<number>;
}

export function useMappingState(): [MappingState, (change: (s: MappingState) => MappingState) => void, () => void] {
  const [state, setState] = useState<MappingState>({ into: {}, left: new Set() });
  return [state, (change) => setState((s) => change(s)), () => setState({ into: {}, left: new Set() })];
}

/** The move request rows: every picked source player (or all of them) with its target. */
export function toMoves(state: MappingState, source: readonly RosterPlayer[], target: readonly RosterPlayer[], all: boolean): PlayerMove[] {
  return source
    .filter((p) => all || !state.left.has(p.id))
    .map((p) => ({ playerId: p.id, intoPlayerId: p.id in state.into ? (state.into[p.id] ?? null) : defaultMoveTarget(p.name, target) }));
}

/** Picks (or leaves behind) source players. */
export function pick(state: MappingState, ids: readonly number[], on: boolean): MappingState {
  const left = new Set(state.left);
  for (const id of ids) {
    if (on) left.delete(id);
    else left.add(id);
  }
  return { ...state, left };
}

export function PlayerMappingTable(props: {
  source: readonly RosterPlayer[];
  target: readonly RosterPlayer[];
  targetName: string;
  state: MappingState;
  onChange: (change: (s: MappingState) => MappingState) => void;
  /** Show a checkbox per player (move-in). Without it every player moves (group merge). */
  pickable: boolean;
  preview: MovePreview | undefined;
}) {
  const { source, target, state, onChange, pickable } = props;
  const moves = new Map(toMoves(state, source, target, true).map((m) => [m.playerId, m.intoPlayerId]));
  const problemsByPlayer = new Map<number, string[]>();
  for (const p of props.preview?.problems ?? []) {
    if (p.playerId !== null) problemsByPlayer.set(p.playerId, [...(problemsByPlayer.get(p.playerId) ?? []), p.message]);
  }
  const allPicked = source.every((p) => !state.left.has(p.id));
  const setPicked = (ids: number[], on: boolean) => onChange((s) => pick(s, ids, on));

  if (source.length === 0) return <p className="text-sm text-slate-500">This group has no players.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-800">
          <tr>
            {pickable && (
              <th className="w-8 py-2 pr-2 font-medium">
                <input
                  type="checkbox"
                  aria-label="Pick all players"
                  checked={allPicked}
                  onChange={(e) => setPicked(
                    source.map((p) => p.id),
                    e.target.checked,
                  )}
                />
              </th>
            )}
            <th className="py-2 pr-3 font-medium">Player</th>
            <th className="py-2 pr-3 text-right font-medium">Games</th>
            <th className="py-2 font-medium">Becomes, in {props.targetName}</th>
          </tr>
        </thead>
        <tbody>
          {source.map((p) => {
            const into = moves.get(p.id) ?? null;
            const off = pickable && state.left.has(p.id);
            const problems = off ? [] : (problemsByPlayer.get(p.id) ?? []);
            return (
              <tr key={p.id} className={`border-b border-slate-100 align-top dark:border-slate-900 ${off ? 'text-slate-400 dark:text-slate-600' : ''}`}>
                {pickable && (
                  <td className="py-2 pr-2">
                    <input type="checkbox" aria-label={`Move ${p.name}`} checked={!off} onChange={(e) => setPicked([p.id], e.target.checked)} />
                  </td>
                )}
                <td className="py-2 pr-3">
                  <span className="font-medium">{p.name}</span>
                  {p.archived && <span className="text-xs text-slate-500"> (archived)</span>}
                  {p.claimedByName && <span className="block text-xs text-slate-500">claimed by {p.claimedByName}</span>}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums">{p.games}</td>
                <td className="space-y-1 py-2">
                  <select
                    className={inputClass}
                    aria-label={`${p.name} becomes`}
                    disabled={off}
                    value={into === null ? 'new' : String(into)}
                    onChange={(e) => onChange((s) => ({ ...s, into: { ...s.into, [p.id]: e.target.value === 'new' ? null : Number(e.target.value) } }))}
                  >
                    <option value="new">A new player: {p.name}</option>
                    {target.length > 0 && (
                      <optgroup label={`Same person as, in ${props.targetName}`}>
                        {target.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                            {t.claimedByName ? ` (claimed by ${t.claimedByName})` : ''}
                            {t.archived ? ' (archived)' : ''}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  {problems.map((m) => (
                    <span key={m} className="block text-sm text-red-600">
                      {m}
                    </span>
                  ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** What the move will do, what stops it, and a way to pick the players a blocking game is missing. */
export function MovePreviewPanel({
  preview,
  error,
  loading,
  onPick,
}: {
  preview: MovePreview | undefined;
  error: string | null;
  loading: boolean;
  /** Pick these source players (for a blocking game). Leave out where every player moves. */
  onPick?: (ids: number[]) => void;
}) {
  if (error) return <FormError message={error} />;
  if (!preview) return <p className="text-sm text-slate-500">{loading ? 'Checking…' : 'Pick players to see what moves.'}</p>;
  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const general = preview.problems.filter((p) => p.playerId === null);
  return (
    <div className={`space-y-3 ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
      <p className="text-sm">
        {n(preview.merged, 'player')} merged into existing players, {n(preview.added, 'new player')} added, {n(preview.games, 'game')} moved
        {preview.members > 0 && `, ${n(preview.members, 'member')} joining`}.
      </p>
      {general.map((p) => (
        <FormError key={p.message} message={p.message} />
      ))}
      {preview.problems.length > general.length && (
        <p className="text-sm text-red-600">Fix the problems shown next to the players above.</p>
      )}
      {preview.blocking.length > 0 && (
        <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm dark:border-amber-800 dark:bg-amber-950">
          <p>
            {n(preview.blocking.length, 'game')} can&apos;t move, because only some of {preview.blocking.length === 1 ? 'its' : 'their'} players are
            picked. Pick the other players too, or leave out the ones who played in {preview.blocking.length === 1 ? 'it' : 'them'}.
          </p>
          <ul className="space-y-1">
            {preview.blocking.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-x-3">
                <Link to={`/games/${g.id}`} className="text-indigo-600 hover:underline dark:text-indigo-400">
                  {formatDate(g.playedOn)}
                </Link>
                <span>not picked: {g.missing.map((p) => p.name).join(', ')}</span>
                {onPick && (
                  <button type="button" className={linkButtonClass} onClick={() => onPick(g.missing.map((p) => p.id))}>
                    Pick them
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
