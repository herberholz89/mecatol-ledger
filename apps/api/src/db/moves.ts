import type { BlockingGame, MovePreview, MoveProblem, PlayerMove } from '@mecatol/shared';
import { HttpError, notFound } from '../http-error.js';
import { isUniqueViolation, rows, type Db, type Queryable } from './sql.js';

// Moves players (and the games they played) from a source group into a target group: "Move players
// into group" and an admin's group merge. Each source player is either merged into a target player
// (their seats move onto that player and they're deleted) or brought in as a new player. A game moves
// when all its players do; one with only some of them picked blocks the move.

export interface MoveRequest {
  sourceGroupId: number;
  targetGroupId: number;
  mappings: PlayerMove[];
  /** A group merge: every source player is mapped, the source's members join the target, and the source is deleted. */
  merge: { keepOwners: boolean } | null;
}

type Actor = { id: string; role: string };

interface PreviewRow {
  source_name: string | null;
  target_name: string | null;
  listed: { id: number; name: string; group_id: number; user_id: string | null; claimed_by: string | null }[] | null;
  target_players: { id: number; name: string; user_id: string | null }[] | null;
  source_players: number;
  games: number;
  blocking: BlockingGame[] | null;
  clashes: { a: number; b: number }[] | null;
  members: number;
}

/** Parameters shared by the preview and the write: $1 source, $2 target, $3 source ids, $4 target ids (null: add as new). */
const baseValues = (req: MoveRequest) => [
  req.sourceGroupId,
  req.targetGroupId,
  req.mappings.map((m) => m.playerId),
  req.mappings.map((m) => m.intoPlayerId),
];

const MAPPING_CTE = 'm as (select * from unnest($3::int[], $4::int[]) as m(src, tgt))';

/**
 * What the move would do, and what stops it: missing or moved players, name and claim collisions,
 * two players who sat in the same game mapped onto one, and games with only some players picked.
 * One read. 404 if either group is gone.
 */
export async function previewMove(db: Queryable, req: MoveRequest): Promise<MovePreview> {
  const [row] = await rows<PreviewRow>(
    db,
    `with ${MAPPING_CTE},
     blocking as (
       select g.id, g.played_on from games g
       where g.group_id = $1
         and exists (select 1 from game_players gp where gp.game_id = g.id and gp.player_id in (select src from m))
         and exists (select 1 from game_players gp where gp.game_id = g.id and gp.player_id not in (select src from m))
     )
     select
       (select name from groups where id = $1) as source_name,
       (select name from groups where id = $2) as target_name,
       (select json_agg(json_build_object('id', p.id, 'name', p.name, 'group_id', p.group_id, 'user_id', p.user_id, 'claimed_by', u.display_name))
          from players p left join app_users u on u.id = p.user_id where p.id in (select src from m)) as listed,
       (select json_agg(json_build_object('id', id, 'name', name, 'user_id', user_id)) from players where group_id = $2) as target_players,
       (select count(*) from players where group_id = $1)::int as source_players,
       (select count(*) from games g where g.group_id = $1
          and exists (select 1 from game_players gp where gp.game_id = g.id and gp.player_id in (select src from m))
          and not exists (select 1 from blocking b where b.id = g.id))::int as games,
       (select json_agg(json_build_object(
                 'id', b.id, 'playedOn', b.played_on::text,
                 'missing', (select json_agg(json_build_object('id', p.id, 'name', p.name) order by lower(p.name))
                             from game_players gp join players p on p.id = gp.player_id
                             where gp.game_id = b.id and gp.player_id not in (select src from m)))
               order by b.played_on desc nulls last, b.id desc)
          from blocking b) as blocking,
       (select json_agg(distinct jsonb_build_object('a', ma.src, 'b', mb.src))
          from m ma join m mb on ma.tgt = mb.tgt and ma.src < mb.src
          join game_players a on a.player_id = ma.src join game_players b on b.player_id = mb.src and b.game_id = a.game_id) as clashes,
       (select count(*) from group_members s where s.group_id = $1 and $5::boolean
          and not exists (select 1 from group_members t where t.group_id = $2 and t.user_id = s.user_id))::int as members`,
    [...baseValues(req), req.merge !== null],
  );
  if (!row) throw new Error('move preview returned no row');
  if (row.source_name === null) throw notFound('Group to move from');
  if (row.target_name === null) throw notFound('Group');

  const sourceName = row.source_name;
  const targetName = row.target_name;
  const listed = new Map((row.listed ?? []).map((p) => [p.id, p]));
  const targetPlayers = row.target_players ?? [];
  const targetById = new Map(targetPlayers.map((p) => [p.id, p]));
  const problems: MoveProblem[] = [];
  const problem = (playerId: number | null, message: string) => problems.push({ playerId, message });

  for (const m of req.mappings) {
    const src = listed.get(m.playerId);
    if (!src || src.group_id !== req.sourceGroupId) {
      problem(m.playerId, `A player picked is no longer in ${sourceName}. Reload and try again.`);
      continue;
    }
    if (m.intoPlayerId === null) {
      const same = targetPlayers.find((t) => t.name.toLowerCase() === src.name.toLowerCase());
      if (same) problem(src.id, `${targetName} already has a player named ${same.name}. Move ${src.name} onto them, or rename one first.`);
    } else {
      const tgt = targetById.get(m.intoPlayerId);
      if (!tgt) {
        problem(src.id, `The player picked for ${src.name} is no longer in ${targetName}. Reload and try again.`);
        continue;
      }
      if (src.user_id && tgt.user_id && src.user_id !== tgt.user_id) {
        problem(src.id, `${src.name} and ${tgt.name} are claimed by different accounts. Remove one of the claims first.`);
        continue;
      }
    }
    // A claim moves along, and an account can claim only one player per group.
    if (src.user_id) {
      const other = targetPlayers.find((t) => t.user_id === src.user_id && t.id !== m.intoPlayerId);
      if (other) {
        problem(src.id, `${src.claimed_by ?? 'The account that claimed ' + src.name} has already claimed ${other.name} in ${targetName}. Remove one of the claims first.`);
      }
    }
  }

  // Two claimed players (so two accounts: one claim per group) can't become one.
  const claimedInto = new Map<number, string>();
  for (const m of req.mappings) {
    const src = listed.get(m.playerId);
    if (m.intoPlayerId === null || !src?.user_id) continue;
    const earlier = claimedInto.get(m.intoPlayerId);
    const tgtName = targetById.get(m.intoPlayerId)?.name ?? 'one player';
    if (earlier) problem(src.id, `${earlier} and ${src.name} are claimed by different accounts, so they can't both become ${tgtName}.`);
    else claimedInto.set(m.intoPlayerId, src.name);
  }

  const intoOf = new Map(req.mappings.map((m) => [m.playerId, m.intoPlayerId]));
  for (const { a, b } of row.clashes ?? []) {
    const into = intoOf.get(a);
    const tgtName = (into != null && targetById.get(into)?.name) || 'one player';
    problem(b, `${listed.get(a)?.name ?? 'Two players'} and ${listed.get(b)?.name ?? 'another'} played in the same game, so they can't both become ${tgtName}.`);
  }

  if (req.merge && row.source_players !== req.mappings.length) {
    problem(null, `${sourceName} has ${row.source_players} ${row.source_players === 1 ? 'player' : 'players'}. Map every one of them. Reload if it just changed.`);
  }

  const merged = req.mappings.filter((m) => m.intoPlayerId !== null).length;
  return {
    merged,
    added: req.mappings.length - merged,
    games: row.games,
    members: row.members,
    blocking: (row.blocking ?? []).map((b) => ({ ...b, missing: b.missing ?? [] })),
    problems,
  };
}

function throwIfStopped(preview: MovePreview): void {
  const [first] = preview.problems;
  if (first) throw new HttpError(409, first.message, { preview });
  const n = preview.blocking.length;
  if (n > 0) {
    throw new HttpError(
      409,
      `${n} ${n === 1 ? 'game has' : 'games have'} only some of ${n === 1 ? 'its' : 'their'} players picked. Pick the other players too, or leave out the ones in ${n === 1 ? 'that game' : 'those games'}.`,
      { preview },
    );
  }
}

/**
 * Previews, then moves, in one batch (an HTTP transaction):
 * 1. Locks the players involved, the source games they played, and both groups, in that order (the
 *    order game writes take their locks in, so they wait rather than deadlock). From here no seat can
 *    be added for those players and none of those games can change.
 * 2. One statement does the rest, guarded by `ok`, which re-checks the preview's rules and the actor's
 *    rights: claims move onto target players, seats move onto them, the games move, new players move,
 *    merged players are deleted, and for a group merge the members move and the source is deleted.
 *    Foreign keys are checked at the end of the statement, after everything moved.
 *
 * Returns the preview. 409 (with the preview) when it's stopped, or when something changed in between.
 */
export async function movePlayers(db: Db, req: MoveRequest, actor: Actor): Promise<MovePreview> {
  const preview = await previewMove(db, req);
  throwIfStopped(preview);

  const values = [...baseValues(req), actor.role === 'admin', actor.id, req.merge !== null, req.merge?.keepOwners ?? false];
  const ok = 'exists (select 1 from ok)';
  let done: boolean;
  try {
    const results = await db.batch([
      {
        text: `select id from players where id = any($1::int[]) or id = any($2::int[]) order by id for update`,
        values: [values[2], values[3]],
      },
      {
        text: `select id from games where group_id = $1
                 and ($3::boolean or id in (select game_id from game_players where player_id = any($2::int[])))
               order by id for update`,
        values: [req.sourceGroupId, values[2], req.merge !== null],
      },
      { text: 'select id from groups where id in ($1, $2) order by id for update', values: [req.sourceGroupId, req.targetGroupId] },
      {
        text: `with ${MAPPING_CTE},
               ok as (
                 select 1 where $1::int <> $2::int
                   and exists (select 1 from groups where id = $1) and exists (select 1 from groups where id = $2)
                   and ($5::boolean or (not $7::boolean
                        and exists (select 1 from group_members where group_id = $1 and user_id = $6 and role = 'owner')
                        and exists (select 1 from group_members where group_id = $2 and user_id = $6)))
                   and (select count(*) from players where id in (select src from m) and group_id = $1) = (select count(*) from m)
                   and (select count(*) from players where id in (select tgt from m) and group_id = $2) = (select count(distinct tgt) from m)
                   and (not $7::boolean or (select count(*) from players where group_id = $1) = (select count(*) from m))
                   -- No game with only some of its players picked.
                   and not exists (
                     select 1 from game_players a join games g on g.id = a.game_id join game_players b on b.game_id = a.game_id
                     where g.group_id = $1 and a.player_id in (select src from m) and b.player_id not in (select src from m))
                   -- No claims colliding: a claimed player onto one claimed by someone else, or two claimed players onto one.
                   and not exists (
                     select 1 from m join players s on s.id = m.src join players t on t.id = m.tgt
                     where s.user_id is not null and t.user_id is not null and s.user_id <> t.user_id)
                   and not exists (
                     select 1 from m join players s on s.id = m.src
                     where s.user_id is not null and m.tgt is not null group by m.tgt having count(*) > 1)
               ), claims as (
                 update players t set user_id = s.user_id
                 from m join players s on s.id = m.src
                 where t.id = m.tgt and t.user_id is null and s.user_id is not null and ${ok}
               ), seats as (
                 update game_players gp set player_id = m.tgt from m
                 where gp.player_id = m.src and m.tgt is not null and ${ok}
               ), moved_games as (
                 update games g set group_id = $2
                 where g.group_id = $1 and ${ok}
                   and ($7::boolean or exists (select 1 from game_players gp where gp.game_id = g.id and gp.player_id in (select src from m)))
               ), added as (
                 update players p set group_id = $2 from m
                 where p.id = m.src and m.tgt is null and p.group_id = $1 and ${ok}
               ), merged as (
                 delete from players p using m
                 where p.id = m.src and m.tgt is not null and p.group_id = $1 and ${ok}
               ), members as (
                 insert into group_members (group_id, user_id, role)
                 select $2, s.user_id, case when $8::boolean and s.role = 'owner' then 'owner' else 'member' end
                 from group_members s where s.group_id = $1 and $7::boolean and ${ok}
                 on conflict (group_id, user_id) do update set role = 'owner' where excluded.role = 'owner'
               ), dropped as (
                 delete from groups where id = $1 and $7::boolean and ${ok}
               )
               select ${ok} as done`,
        values,
      },
    ]);
    done = (results[3]?.[0] as { done?: boolean } | undefined)?.done === true;
  } catch (err) {
    if (isUniqueViolation(err, 'game_players_game_id_player_id_pk')) {
      throw new HttpError(409, 'Two players moved onto the same player played in the same game. Reload and try again.');
    }
    if (isUniqueViolation(err, 'one_player_per_user')) throw new HttpError(409, 'Two claims by the same account would end up in one group. Remove one of them first.');
    if (isUniqueViolation(err, 'players_roster_name_unique')) throw new HttpError(409, 'A player with the same name was just added to the group. Reload and try again.');
    // A player or game added to the source group at the same moment, so it can't be deleted.
    if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23503') {
      throw new HttpError(409, 'The groups changed while moving. Reload and try again.');
    }
    throw err;
  }
  if (done) return preview;
  // Something changed between the preview and the write. Say what, if the preview can.
  throwIfStopped(await previewMove(db, req));
  throw new HttpError(409, 'The groups changed while moving. Reload and try again.');
}
