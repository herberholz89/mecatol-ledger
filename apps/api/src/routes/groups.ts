import {
  canManageGroup,
  canRemoveMember,
  groupBodySchema,
  groupsQuerySchema,
  INVITE_TOKEN_PATTERN,
  updateMemberSchema,
} from '@mecatol/shared';
import { Hono, type Context } from 'hono';
import { requireUser } from '../auth/middleware.js';
import { getDb } from '../db/connections.js';
import {
  acceptInvite,
  createGroup,
  createInvite,
  deleteGroup,
  getGroupDetail,
  getGroupRole,
  getInvitePreview,
  listInvites,
  listMyGroups,
  removeMember,
  renameGroup,
  revokeInvite,
  setMemberRole,
} from '../db/groups.js';
import type { AppEnv } from '../env.js';
import { forbidden, notFound, parseId, parseOr400 } from '../http-error.js';

const body = (c: Context<AppEnv>) => c.req.json().catch(() => null);
const origin = (c: Context<AppEnv>) => new URL(c.req.url).origin;
const ownersOnly = () => forbidden("Only the group's owners or an admin can do that");

/** Loads `:id` (404 if missing) and the signed-in user's role in it. */
async function loadGroup(c: Context<AppEnv>) {
  const id = parseId(c.req.param('id') ?? '', 'Group');
  const db = getDb(c.env.DATABASE_URL);
  const [group, role] = await Promise.all([getGroupDetail(db, id), getGroupRole(db, id, c.var.user.id)]);
  if (!group) throw notFound('Group');
  return { db, id, group, role };
}

/** Like loadGroup, for routes only owners and admins may use. */
async function loadManagedGroup(c: Context<AppEnv>) {
  const loaded = await loadGroup(c);
  if (!canManageGroup(c.var.user, loaded.role)) throw ownersOnly();
  return loaded;
}

export const groupsRoute = new Hono<AppEnv>()
  /** `?mine=true`: the groups you're in. The first call creates your personal group. */
  .get('/', requireUser, async (c) => {
    parseOr400(groupsQuerySchema, c.req.query());
    return c.json(await listMyGroups(getDb(c.env.DATABASE_URL), c.var.user.id));
  })
  /** A new group, with you as its owner. */
  .post('/', requireUser, async (c) => {
    const { name } = parseOr400(groupBodySchema, await body(c));
    return c.json(await createGroup(getDb(c.env.DATABASE_URL), c.var.user.id, name), 201);
  })
  /** Public: name, counts and members. */
  .get('/:id', async (c) => {
    const group = await getGroupDetail(getDb(c.env.DATABASE_URL), parseId(c.req.param('id'), 'Group'));
    if (!group) throw notFound('Group');
    return c.json(group);
  })
  /** Rename. Owners or admins. */
  .patch('/:id', requireUser, async (c) => {
    const { name } = parseOr400(groupBodySchema, await body(c));
    const { db, id } = await loadManagedGroup(c);
    if (!(await renameGroup(db, id, name, c.var.user))) throw ownersOnly();
    return c.json(await getGroupDetail(db, id));
  })
  /** Delete a group with no games. Owners or admins; not your only group. */
  .delete('/:id', requireUser, async (c) => {
    const { db, id } = await loadManagedGroup(c);
    await deleteGroup(db, id, c.var.user);
    return c.body(null, 204);
  })
  /** Owners or admins remove a member; anyone in the group can remove themselves (leave). */
  .delete('/:id/members/:userId', requireUser, async (c) => {
    const userId = c.req.param('userId');
    const { db, id, role } = await loadGroup(c);
    if (!canRemoveMember(c.var.user, role, userId)) {
      throw role || c.var.user.id !== userId ? ownersOnly() : notFound('Member');
    }
    await removeMember(db, id, userId, c.var.user);
    return c.body(null, 204);
  })
  /** Make a member an owner, or an owner a member. Owners or admins. A group keeps at least one owner. */
  .patch('/:id/members/:userId', requireUser, async (c) => {
    const { role: newRole } = parseOr400(updateMemberSchema, await body(c));
    const { db, id } = await loadManagedGroup(c);
    await setMemberRole(db, id, c.req.param('userId'), newRole, c.var.user);
    return c.json(await getGroupDetail(db, id));
  })
  /** Open invite links. Owners or admins. */
  .get('/:id/invites', requireUser, async (c) => {
    const { db, id } = await loadManagedGroup(c);
    return c.json(await listInvites(db, id, origin(c)));
  })
  .post('/:id/invites', requireUser, async (c) => {
    const { db, id } = await loadManagedGroup(c);
    const invite = await createInvite(db, id, c.var.user, origin(c));
    if (!invite) throw ownersOnly();
    return c.json(invite, 201);
  })
  /** Revoke a link. People who joined with it stay. */
  .delete('/:id/invites/:token', requireUser, async (c) => {
    const { db, id } = await loadManagedGroup(c);
    if (!(await revokeInvite(db, id, c.req.param('token'), c.var.user))) throw notFound('Invite');
    return c.body(null, 204);
  });

const inviteToken = (c: Context<AppEnv>) => {
  const token = c.req.param('token') ?? '';
  if (!INVITE_TOKEN_PATTERN.test(token)) throw notFound('Invite');
  return token;
};

export const invitesRoute = new Hono<AppEnv>()
  /** Public preview of an invite link: which group, how many members. */
  .get('/:token', async (c) => c.json(await getInvitePreview(getDb(c.env.DATABASE_URL), inviteToken(c))))
  /** Join the link's group as a member. */
  .post('/:token/accept', requireUser, async (c) => {
    return c.json(await acceptInvite(getDb(c.env.DATABASE_URL), inviteToken(c), c.var.user.id));
  });
