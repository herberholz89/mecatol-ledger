import {
  canManagePlayer,
  canUnclaimPlayer,
  createPlayerSchema,
  mergePlayerSchema,
  playersQuerySchema,
  updatePlayerSchema,
  type GroupRole,
  type RosterPlayer,
} from '@mecatol/shared';
import { Hono, type Context } from 'hono';
import { requireUser, requireUserWhenPersonal } from '../auth/middleware.js';
import { getDb } from '../db/connections.js';
import { getPlayerGroupRole } from '../db/groups.js';
import {
  claimPlayer,
  createPlayer,
  deletePlayer,
  getPlayer,
  listPlayers,
  mergePlayers,
  unclaimPlayer,
  updatePlayer,
} from '../db/players.js';
import type { Db } from '../db/sql.js';
import type { AppEnv } from '../env.js';
import { forbidden, notFound, parseId, parseOr400 } from '../http-error.js';

/** Loads `:id` (404 if missing) for a signed-in route. */
async function loadPlayer(c: Context<AppEnv>): Promise<{ db: Db; player: RosterPlayer }> {
  const id = parseId(c.req.param('id') ?? '', 'Player');
  const db = getDb(c.env.DATABASE_URL);
  const player = await getPlayer(db, id);
  if (!player) throw notFound('Player');
  return { db, player };
}

/** Also loads the user's role in the player's group (null if they aren't in it). */
async function loadPlayerAndRole(c: Context<AppEnv>): Promise<{ db: Db; player: RosterPlayer; groupRole: GroupRole | null }> {
  const id = parseId(c.req.param('id') ?? '', 'Player');
  const db = getDb(c.env.DATABASE_URL);
  const [player, groupRole] = await Promise.all([getPlayer(db, id), getPlayerGroupRole(db, id, c.var.user.id)]);
  if (!player) throw notFound('Player');
  return { db, player, groupRole };
}

/** Loads `:id` and checks the user is in its group or is an admin. */
async function loadManagedPlayer(c: Context<AppEnv>) {
  const loaded = await loadPlayerAndRole(c);
  if (!canManagePlayer(c.var.user, loaded.groupRole)) throw forbidden("Only members of this player's group or an admin can change them");
  return loaded;
}

const body = (c: Context<AppEnv>) => c.req.json().catch(() => null);

export const playersRoute = new Hono<AppEnv>()
  /** All players, or one group's (`groupId`), your groups' (`mine=true`), those a user added (`createdBy`) or claimed (`claimedBy`). */
  .get('/', requireUserWhenPersonal, async (c) => {
    const { mine, ...filter } = parseOr400(playersQuerySchema, c.req.query());
    return c.json(await listPlayers(getDb(c.env.DATABASE_URL), { ...filter, memberId: mine ? c.var.user.id : undefined }));
  })
  .get('/:id', async (c) => {
    const player = await getPlayer(getDb(c.env.DATABASE_URL), parseId(c.req.param('id'), 'Player'));
    if (!player) throw notFound('Player');
    return c.json(player);
  })
  /** Adds a player to a group you're in. */
  .post('/', requireUser, async (c) => {
    const { groupId, name } = parseOr400(createPlayerSchema, await body(c));
    return c.json(await createPlayer(getDb(c.env.DATABASE_URL), c.var.user.id, groupId, name), 201);
  })
  /** Rename or archive. Group member or admin. */
  .patch('/:id', requireUser, async (c) => {
    const change = parseOr400(updatePlayerSchema, await body(c));
    const { db, player } = await loadManagedPlayer(c);
    return c.json(await updatePlayer(db, player.id, change));
  })
  /** Only players with no games; others are archived or merged. Group member or admin. */
  .delete('/:id', requireUser, async (c) => {
    const { db, player } = await loadManagedPlayer(c);
    await deletePlayer(db, player);
    return c.body(null, 204);
  })
  /** "This is me". Any signed-in user, any group, one player per account. */
  .post('/:id/claim', requireUser, async (c) => {
    const { db, player } = await loadPlayer(c);
    return c.json(await claimPlayer(db, player, c.var.user.id));
  })
  /** The claimant, a group owner or an admin. */
  .delete('/:id/claim', requireUser, async (c) => {
    const { db, player, groupRole } = await loadPlayerAndRole(c);
    if (player.userId === null) return c.json(player);
    if (!canUnclaimPlayer(c.var.user, groupRole, player)) throw forbidden('Only the claimant, a group owner or an admin can remove this claim');
    return c.json(await unclaimPlayer(db, player.id));
  })
  /** Moves `:id`'s seats into `intoPlayerId` (same group) and deletes `:id`. Group member or admin. */
  .post('/:id/merge', requireUser, async (c) => {
    const { intoPlayerId } = parseOr400(mergePlayerSchema, await body(c));
    const { db, player } = await loadManagedPlayer(c);
    const into = await getPlayer(db, intoPlayerId);
    if (!into) throw notFound('Player to merge into');
    return c.json(await mergePlayers(db, player, into));
  });
