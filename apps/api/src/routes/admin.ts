import { addMemberSchema, mergeInSchema } from '@mecatol/shared';
import { Hono, type Context } from 'hono';
import { requireAdmin, requireUser } from '../auth/middleware.js';
import { getDb } from '../db/connections.js';
import { addMember, getGroupDetail, listAllGroups } from '../db/groups.js';
import { movePlayers, previewMove, type MoveRequest } from '../db/moves.js';
import type { AppEnv } from '../env.js';
import { HttpError, parseId, parseOr400 } from '../http-error.js';

const body = (c: Context<AppEnv>) => c.req.json().catch(() => null);

async function mergeRequest(c: Context<AppEnv>): Promise<MoveRequest> {
  const input = parseOr400(mergeInSchema, await body(c));
  const targetGroupId = parseId(c.req.param('id') ?? '', 'Group');
  if (input.sourceGroupId === targetGroupId) throw new HttpError(400, "Can't merge a group into itself");
  return { sourceGroupId: input.sourceGroupId, targetGroupId, mappings: input.mappings, merge: { keepOwners: input.keepOwners } };
}

/** Admin tools for groups: list them all, add members without an invite, merge one group into another. */
export const adminRoute = new Hono<AppEnv>()
  .use(requireUser, requireAdmin)
  .get('/groups', async (c) => c.json(await listAllGroups(getDb(c.env.DATABASE_URL))))
  /** Adds a user as a member. Adding someone already in the group changes nothing. */
  .post('/groups/:id/members', async (c) => {
    const { userId } = parseOr400(addMemberSchema, await body(c));
    const id = parseId(c.req.param('id'), 'Group');
    const db = getDb(c.env.DATABASE_URL);
    await addMember(db, id, userId);
    return c.json(await getGroupDetail(db, id));
  })
  /** What merging the source group into `:id` would do. */
  .post('/groups/:id/merge-in/preview', async (c) => c.json(await previewMove(getDb(c.env.DATABASE_URL), await mergeRequest(c))))
  /** Moves every player, game and member of the source group into `:id`, then deletes the source. */
  .post('/groups/:id/merge-in', async (c) => c.json(await movePlayers(getDb(c.env.DATABASE_URL), await mergeRequest(c), c.var.user)));
