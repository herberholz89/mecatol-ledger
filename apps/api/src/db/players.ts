import type { RosterPlayer } from '@mecatol/shared';
import { HttpError } from '../http-error.js';
import { checkCanAddTo } from './groups.js';
import { isUniqueViolation, rows, type Db, type Queryable } from './sql.js';

interface PlayerRow {
  id: number;
  name: string;
  archived: boolean;
  created_by: string;
  group_id: number | null;
  group_name: string | null;
  user_id: string | null;
  claimed_by_name: string | null;
  games: number;
}

const toPlayer = (r: PlayerRow): RosterPlayer => ({
  id: r.id,
  name: r.name,
  archived: r.archived,
  createdBy: r.created_by,
  groupId: r.group_id,
  groupName: r.group_name,
  userId: r.user_id,
  claimedByName: r.claimed_by_name,
  games: r.games,
});

/** Columns of a RosterPlayer, from `p` (players or a CTE of updated rows). Use with PLAYER_JOINS. */
const PLAYER_COLUMNS = `p.id, p.name, p.archived, p.created_by, p.group_id, g.name as group_name, p.user_id,
  cu.display_name as claimed_by_name,
  (select count(*) from game_players gp where gp.player_id = p.id)::int as games`;
const PLAYER_JOINS = 'left join groups g on g.id = p.group_id left join app_users cu on cu.id = p.user_id';

/** All players, or one group's, everyone in a user's groups, those a user added, or the one they claimed. Sorted by name, ignoring case. */
export async function listPlayers(
  db: Queryable,
  filter: {
    groupId?: number | undefined;
    /** A user id: players in any group they're in. */
    memberId?: string | undefined;
    createdBy?: string | undefined;
    claimedBy?: string | undefined;
  } = {},
): Promise<RosterPlayer[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (filter.groupId !== undefined) conditions.push(`p.group_id = $${values.push(filter.groupId)}`);
  if (filter.memberId) {
    conditions.push(`p.group_id in (select group_id from group_members where user_id = $${values.push(filter.memberId)})`);
  }
  if (filter.createdBy) conditions.push(`p.created_by = $${values.push(filter.createdBy)}`);
  if (filter.claimedBy) conditions.push(`p.user_id = $${values.push(filter.claimedBy)}`);
  const where = conditions.length ? `where ${conditions.join(' and ')}` : '';
  const result = await rows<PlayerRow>(
    db,
    `select ${PLAYER_COLUMNS} from players p ${PLAYER_JOINS} ${where} order by lower(p.name), p.id`,
    values,
  );
  return result.map(toPlayer);
}

export async function getPlayer(db: Queryable, id: number): Promise<RosterPlayer | undefined> {
  const [row] = await rows<PlayerRow>(db, `select ${PLAYER_COLUMNS} from players p ${PLAYER_JOINS} where p.id = $1`, [id]);
  return row && toPlayer(row);
}

const duplicateName = (name: string, existing?: RosterPlayer) =>
  new HttpError(409, `${name} is already in this group`, existing ? { player: existing } : {});

/**
 * Adds a player to a group `user` is in (admins: any group). 409 (with the existing player) if the name is taken,
 * ignoring case. `on conflict` names no columns so it works before and after 0007 moves the unique
 * index from created_by to group_id.
 */
export async function createPlayer(db: Queryable, user: { id: string; role: string }, groupId: number, name: string): Promise<RosterPlayer> {
  await checkCanAddTo(db, groupId, user);
  const createdBy = user.id;
  const [row] = await rows<PlayerRow>(
    db,
    `with p as (
       insert into players (name, created_by, group_id) values ($1, $2, $3)
       on conflict do nothing
       returning *
     )
     select ${PLAYER_COLUMNS} from p ${PLAYER_JOINS}`,
    [name, createdBy, groupId],
  );
  if (row) return toPlayer(row);
  const [existing] = await rows<PlayerRow>(
    db,
    `select ${PLAYER_COLUMNS} from players p ${PLAYER_JOINS}
     where p.group_id = $1 and lower(p.name) = lower($2)`,
    [groupId, name],
  );
  throw duplicateName(name, existing && toPlayer(existing));
}

export async function updatePlayer(
  db: Queryable,
  id: number,
  change: { name?: string | undefined; archived?: boolean | undefined },
): Promise<RosterPlayer> {
  try {
    const [row] = await rows<PlayerRow>(
      db,
      `with p as (
         update players set name = coalesce($2, name), archived = coalesce($3, archived)
         where id = $1 returning *
       )
       select ${PLAYER_COLUMNS} from p ${PLAYER_JOINS}`,
      [id, change.name ?? null, change.archived ?? null],
    );
    if (!row) throw new HttpError(404, 'Player not found');
    return toPlayer(row);
  } catch (err) {
    if (isUniqueViolation(err, 'players_roster_name_unique')) throw duplicateName(change.name ?? 'That name');
    throw err;
  }
}

/**
 * Links `player` to `userId` ("This is me"). Idempotent for the same account. 409 if another
 * account claimed it first, or if this account already claimed a different player in its group.
 */
export async function claimPlayer(db: Queryable, player: RosterPlayer, userId: string): Promise<RosterPlayer> {
  if (player.userId === userId) return player;
  if (player.userId !== null) throw new HttpError(409, `${player.name} is already claimed by ${player.claimedByName ?? 'another account'}`);
  try {
    const [row] = await rows<PlayerRow>(
      db,
      `with p as (update players set user_id = $2 where id = $1 and user_id is null returning *)
       select ${PLAYER_COLUMNS} from p ${PLAYER_JOINS}`,
      [player.id, userId],
    );
    // Claimed by someone else between the read and the write.
    if (!row) throw new HttpError(409, `${player.name} is already claimed by another account`);
    return toPlayer(row);
  } catch (err) {
    if (!isUniqueViolation(err, 'one_player_per_user')) throw err;
    const [claimed] = await listPlayers(db, { claimedBy: userId, groupId: player.groupId ?? undefined });
    throw new HttpError(409, `You've already claimed ${claimed?.name ?? 'another player'} in this group. Remove that claim first.`, {
      ...(claimed ? { player: claimed } : {}),
    });
  }
}

/** Removes the claim on `id`. The route checks who may do this. */
export async function unclaimPlayer(db: Queryable, id: number): Promise<RosterPlayer> {
  const [row] = await rows<PlayerRow>(
    db,
    `with p as (update players set user_id = null where id = $1 returning *)
     select ${PLAYER_COLUMNS} from p ${PLAYER_JOINS}`,
    [id],
  );
  if (!row) throw new HttpError(404, 'Player not found');
  return toPlayer(row);
}

/**
 * Moves every seat of `from` to `into` (same group) and deletes `from`, in one transaction.
 * A claim on `from` moves to `into`. 409 if both played in the same game, or both are claimed.
 */
export async function mergePlayers(db: Db, from: RosterPlayer, into: RosterPlayer): Promise<RosterPlayer> {
  if (from.id === into.id) throw new HttpError(400, "Can't merge a player into itself");
  if (from.groupId === null || from.groupId !== into.groupId) throw new HttpError(400, 'Only players in the same group can be merged');
  if (from.userId !== null && into.userId !== null) {
    throw new HttpError(409, 'Both players are claimed by different accounts. Remove one claim first.');
  }
  const [shared] = await rows<{ count: number }>(
    db,
    `select count(*)::int as count from game_players a join game_players b using (game_id)
     where a.player_id = $1 and b.player_id = $2`,
    [from.id, into.id],
  );
  if (shared && shared.count > 0) throw sharedGames(from, into, shared.count);

  // The batch first locks both players, so neither can move to another group or be deleted until it
  // commits. Each statement then repeats "both are in the group": the batch can't read between steps.
  // The seat move is checked by the (game_id, player_id) primary key, so a game both joined since the
  // check above fails it.
  const claim = from.userId;
  const bothInGroup = `exists (select 1 from players where id = $1 and group_id = $3)
    and exists (select 1 from players where id = $2 and group_id = $3)`;
  const ids = [from.id, into.id, from.groupId];
  let deleted: unknown[] | undefined;
  try {
    const results = await db.batch([
      { text: 'select id from players where id in ($1, $2) order by id for update', values: [from.id, into.id] },
      { text: `update game_players set player_id = $2 where player_id = $1 and ${bothInGroup}`, values: ids },
      ...(claim === null
        ? []
        : [
            {
              text: `update players set user_id = null where id = $1 and user_id = $4 and ${bothInGroup}
                     and exists (select 1 from players where id = $2 and user_id is null)`,
              values: [...ids, claim],
            },
            { text: `update players set user_id = $4 where id = $2 and user_id is null and ${bothInGroup}`, values: [...ids, claim] },
          ]),
      { text: `delete from players where id = $1 and ${bothInGroup} returning id`, values: ids },
    ]);
    deleted = results.at(-1);
  } catch (err) {
    if (isUniqueViolation(err, 'game_players_game_id_player_id_pk')) throw sharedGames(from, into);
    // A seat added for `from` while `into` was deleted: the delete's foreign key stops it.
    if (isForeignKeyViolation(err)) throw new HttpError(409, `${into.name} no longer exists`);
    throw err;
  }
  const merged = await getPlayer(db, into.id);
  if (!merged) throw new HttpError(409, `${into.name} no longer exists`);
  if (!deleted?.length) throw new HttpError(409, `${from.name} or ${into.name} was moved to another group. Reload and try again.`);
  return merged;
}

const sharedGames = (from: RosterPlayer, into: RosterPlayer, count?: number) =>
  new HttpError(
    409,
    `${from.name} and ${into.name} played in the same game${count === undefined || count === 1 ? '' : ` (${count} games)`}, so they can't be the same person`,
  );

/** Deletes a player who isn't in any games. 409 otherwise (archive or merge them instead). */
export async function deletePlayer(db: Queryable, player: RosterPlayer): Promise<void> {
  const inGames = () =>
    new HttpError(409, `${player.name} is in games, so they can't be deleted. Archive or merge them instead.`);
  try {
    const deleted = await rows<{ id: number }>(
      db,
      `delete from players p where p.id = $1
       and not exists (select 1 from game_players gp where gp.player_id = p.id) returning p.id`,
      [player.id],
    );
    if (deleted.length > 0) return;
  } catch (err) {
    // A seat inserted at the same moment.
    if (isForeignKeyViolation(err)) throw inGames();
    throw err;
  }
  if (await getPlayer(db, player.id)) throw inGames();
  throw new HttpError(404, 'Player not found');
}

function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23503';
}
