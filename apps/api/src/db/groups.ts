import { INVITE_DAYS, type AdminGroup, type GroupDetail, type GroupInvite, type GroupRole, type InvitePreview, type MyGroup } from '@mecatol/shared';
import { forbidden, HttpError, notFound } from '../http-error.js';
import { iso, rows, type Db, type Queryable } from './sql.js';

export const notInGroup = () => new HttpError(403, "You're not in that group");

/**
 * A personal group's name, from an SQL expression for the owner's display name. 0006_groups.sql
 * names backfilled groups the same way. updateDisplayName relies on it to spot groups still
 * carrying their default name.
 */
export const defaultGroupName = (displayName: string) =>
  `coalesce(nullif(btrim(left(btrim(${displayName}), 50)), ''), 'Unnamed player') || '''s games'`;

const selectMyGroups = (db: Queryable, userId: string) =>
  rows<MyGroup>(
    db,
    `select g.id, g.name, m.role from group_members m join groups g on g.id = m.group_id
     where m.user_id = $1 order by m.joined_at, g.id`,
    [userId],
  );

/** The groups a user is in, oldest membership first. Creates their personal group if they have none. */
export async function listMyGroups(db: Db, userId: string): Promise<MyGroup[]> {
  const groups = await selectMyGroups(db, userId);
  if (groups.length > 0) return groups;
  await db.batch([
    // Two first requests at once: the second waits here, then sees the first one's membership.
    { text: 'select id from app_users where id = $1 for update', values: [userId] },
    {
      text: `with g as (
               insert into groups (name, created_by)
               select ${defaultGroupName('u.display_name')}, u.id from app_users u
               where u.id = $1 and not exists (select 1 from group_members where user_id = $1)
               returning id
             )
             insert into group_members (group_id, user_id, role) select g.id, $1, 'owner' from g`,
      values: [userId],
    },
  ]);
  return selectMyGroups(db, userId);
}

/** The user's role in a group, or null if they aren't in it (or it doesn't exist). */
export async function getGroupRole(db: Queryable, groupId: number, userId: string): Promise<GroupRole | null> {
  const [row] = await rows<{ role: GroupRole }>(db, 'select role from group_members where group_id = $1 and user_id = $2', [groupId, userId]);
  return row?.role ?? null;
}

/** The user's role in a player's group, or null. */
export async function getPlayerGroupRole(db: Queryable, playerId: number, userId: string): Promise<GroupRole | null> {
  const [row] = await rows<{ role: GroupRole }>(
    db,
    `select m.role from players p join group_members m on m.group_id = p.group_id where p.id = $1 and m.user_id = $2`,
    [playerId, userId],
  );
  return row?.role ?? null;
}

/**
 * Checks that `user` may add players, games or imports to a group: members, and admins in any
 * group. 404 if the group doesn't exist. Returns the user's role (null for an admin who isn't in it).
 */
export async function checkCanAddTo(db: Queryable, groupId: number, user: { id: string; role: string }): Promise<GroupRole | null> {
  const [row] = await rows<{ found: boolean; role: GroupRole | null }>(
    db,
    `select exists (select 1 from groups where id = $1) as found,
            (select role from group_members where group_id = $1 and user_id = $2) as role`,
    [groupId, user.id],
  );
  if (!row?.found) throw notFound('Group');
  if (!row.role && user.role !== 'admin') throw notInGroup();
  return row.role;
}

/** Creates a group with `userId` as its owner. */
export async function createGroup(db: Queryable, userId: string, name: string): Promise<MyGroup> {
  const [row] = await rows<MyGroup>(
    db,
    `with g as (insert into groups (name, created_by) values ($2, $1) returning id, name),
          m as (insert into group_members (group_id, user_id, role) select id, $1, 'owner' from g)
     select id, name, 'owner' as role from g`,
    [userId, name],
  );
  if (!row) throw new Error('insert into groups returned no row');
  return row;
}

export async function getGroupDetail(db: Queryable, id: number): Promise<GroupDetail | undefined> {
  const [row] = await rows<GroupDetail & { createdAt: Date | string }>(
    db,
    `select g.id, g.name, g.created_at as "createdAt",
            (select count(*) from players where group_id = g.id)::int as players,
            (select count(*) from games where group_id = g.id)::int as games,
            coalesce((
              select json_agg(json_build_object('userId', m.user_id, 'displayName', u.display_name, 'role', m.role, 'joinedAt', m.joined_at)
                              order by m.role = 'owner' desc, m.joined_at, m.user_id)
              from group_members m join app_users u on u.id = m.user_id where m.group_id = g.id
            ), '[]') as members
     from groups g where g.id = $1`,
    [id],
  );
  if (!row) return undefined;
  return { ...row, createdAt: iso(row.createdAt), members: row.members.map((m) => ({ ...m, joinedAt: iso(m.joinedAt) })) };
}

/** SQL that is true when $actor (an admin flag, then a user id) may manage group $group. */
const mayManage = (group: string, isAdmin: string, userId: string) =>
  `(${isAdmin}::boolean or exists (select 1 from group_members where group_id = ${group} and user_id = ${userId} and role = 'owner'))`;

type Actor = { id: string; role: string };

/** Renames a group. Owners or admins. Returns false if the group is gone or the actor may not. */
export async function renameGroup(db: Queryable, id: number, name: string, actor: Actor): Promise<boolean> {
  const result = await rows(
    db,
    `update groups set name = $2 where id = $1 and ${mayManage('$1', '$3', '$4')} returning id`,
    [id, name, actor.role === 'admin', actor.id],
  );
  return result.length > 0;
}

const lastOwner = () => new HttpError(409, 'A group needs at least one owner. Make someone else an owner first.');

/** Serializes membership changes in a group, so two owners stepping down at once can't leave it with none. */
const lockGroup = (groupId: number) => ({ text: 'select id from groups where id = $1 for update', values: [groupId] });

const memberRole = (db: Queryable, groupId: number, userId: string) => getGroupRole(db, groupId, userId);

/**
 * Takes `userId` out of the group: an owner or admin removing them, or the member leaving. Their
 * games and players stay in the group. 409 if they're its last owner.
 */
export async function removeMember(db: Db, groupId: number, userId: string, actor: Actor): Promise<void> {
  if (!(await memberRole(db, groupId, userId))) throw notFound('Member');
  await db.batch([
    lockGroup(groupId),
    {
      text: `delete from group_members m
             where m.group_id = $1 and m.user_id = $2
               and ($2 = $4 or ${mayManage('$1', '$3', '$4')})
               and (m.role <> 'owner' or exists (
                 select 1 from group_members o where o.group_id = $1 and o.role = 'owner' and o.user_id <> $2))`,
      values: [groupId, userId, actor.role === 'admin', actor.id],
    },
  ]);
  const role = await memberRole(db, groupId, userId);
  if (role === 'owner') throw lastOwner();
  if (role) throw forbidden("Only the group's owners or an admin can remove members");
}

/** Makes a member an owner or a plain member. Owners or admins. 409 when demoting the last owner. */
export async function setMemberRole(db: Db, groupId: number, userId: string, role: GroupRole, actor: Actor): Promise<void> {
  if (!(await memberRole(db, groupId, userId))) throw notFound('Member');
  await db.batch([
    lockGroup(groupId),
    {
      text: `update group_members m set role = $3
             where m.group_id = $1 and m.user_id = $2 and ${mayManage('$1', '$4', '$5')}
               and ($3 = 'owner' or exists (
                 select 1 from group_members o where o.group_id = $1 and o.role = 'owner' and o.user_id <> $2))`,
      values: [groupId, userId, role, actor.role === 'admin', actor.id],
    },
  ]);
  const now = await memberRole(db, groupId, userId);
  if (now === null) throw notFound('Member');
  if (now !== role) throw role === 'member' ? lastOwner() : forbidden("Only the group's owners or an admin can change roles");
}

/**
 * Deletes a group that has no games, with its players (none of whom can have played), members and
 * invite links. Owners or admins. Refused while it has games, and when it's the actor's only group
 * (GET /groups?mine=true would just create a new personal group). `games.group_id` doesn't cascade,
 * so the database refuses too if a game is logged at the same moment.
 */
export async function deleteGroup(db: Db, groupId: number, actor: Actor): Promise<void> {
  await db.batch([
    lockGroup(groupId),
    {
      // Foreign keys are checked at the end of the statement, after the players are gone.
      text: `with ok as (
               select 1 from groups g
               where g.id = $1 and ${mayManage('$1', '$2', '$3')}
                 and not exists (select 1 from games where group_id = $1)
                 and (not exists (select 1 from group_members where group_id = $1 and user_id = $3)
                      or exists (select 1 from group_members where group_id <> $1 and user_id = $3))
             ), p as (
               delete from players where group_id = $1 and exists (select 1 from ok)
             )
             delete from groups where id = $1 and exists (select 1 from ok)`,
      values: [groupId, actor.role === 'admin', actor.id],
    },
  ]);
  const [row] = await rows<{ games: number; role: GroupRole | null; others: number }>(
    db,
    `select (select count(*) from games where group_id = g.id)::int as games,
            (select role from group_members where group_id = g.id and user_id = $2) as role,
            (select count(*) from group_members where group_id <> g.id and user_id = $2)::int as others
     from groups g where g.id = $1`,
    [groupId, actor.id],
  );
  if (!row) return;
  if (actor.role !== 'admin' && row.role !== 'owner') throw forbidden("Only the group's owners or an admin can delete it");
  if (row.games > 0) throw new HttpError(409, 'This group has games. Move or delete its games first.');
  if (row.role && row.others === 0) throw new HttpError(409, "You can't delete your only group.");
  throw new Error(`group ${groupId} was not deleted`);
}

/** Every group, for admins: counts and owners' names. Sorted by name, ignoring case. */
export async function listAllGroups(db: Queryable): Promise<AdminGroup[]> {
  return rows<AdminGroup>(
    db,
    `select g.id, g.name,
            (select count(*) from players where group_id = g.id)::int as players,
            (select count(*) from games where group_id = g.id)::int as games,
            (select count(*) from group_members where group_id = g.id)::int as members,
            coalesce((select json_agg(u.display_name order by m.joined_at, m.user_id)
                      from group_members m join app_users u on u.id = m.user_id
                      where m.group_id = g.id and m.role = 'owner'), '[]') as owners
     from groups g order by lower(g.name), g.id`,
  );
}

/**
 * Admins add a user to a group as a member, without an invite. Adding someone who's already in it
 * changes nothing. 404 if the group or the user doesn't exist.
 */
export async function addMember(db: Queryable, groupId: number, userId: string): Promise<void> {
  const [row] = await rows<{ group_found: boolean; user_found: boolean }>(
    db,
    `with added as (
       insert into group_members (group_id, user_id, role)
       select g.id, u.id, 'member' from groups g, app_users u where g.id = $1 and u.id = $2
       on conflict (group_id, user_id) do nothing
     )
     select exists (select 1 from groups where id = $1) as group_found, exists (select 1 from app_users where id = $2) as user_found`,
    [groupId, userId],
  );
  if (!row?.group_found) throw notFound('Group');
  if (!row.user_found) throw notFound('User');
}

interface InviteRow {
  token: string;
  expires_at: Date | string;
  created_at: Date | string;
  created_by_name: string | null;
}

const toInvite = (row: InviteRow, origin: string): GroupInvite => ({
  token: row.token,
  url: `${origin}/join/${row.token}`,
  expiresAt: iso(row.expires_at),
  createdAt: iso(row.created_at),
  createdByName: row.created_by_name,
});

/** 128 random bits, base64url. */
export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The group's invite links that still work, newest first. */
export async function listInvites(db: Queryable, groupId: number, origin: string): Promise<GroupInvite[]> {
  const result = await rows<InviteRow>(
    db,
    `select i.token, i.expires_at, i.created_at, u.display_name as created_by_name
     from group_invites i join app_users u on u.id = i.created_by
     where i.group_id = $1 and not i.revoked and i.expires_at > now()
     order by i.created_at desc, i.token`,
    [groupId],
  );
  return result.map((r) => toInvite(r, origin));
}

/** A new invite link, valid for INVITE_DAYS. Owners or admins; undefined if the actor may not. */
export async function createInvite(db: Queryable, groupId: number, actor: Actor, origin: string): Promise<GroupInvite | undefined> {
  const [row] = await rows<InviteRow>(
    db,
    `with i as (
       insert into group_invites (token, group_id, created_by, expires_at)
       select $1, $2, $3, now() + make_interval(days => $5)
       where ${mayManage('$2', '$4', '$3')}
       returning *
     )
     select i.token, i.expires_at, i.created_at, u.display_name as created_by_name from i join app_users u on u.id = i.created_by`,
    [newInviteToken(), groupId, actor.id, actor.role === 'admin', INVITE_DAYS],
  );
  return row && toInvite(row, origin);
}

/** Revokes a link. People who already joined stay. Owners or admins; false if not allowed or not found. */
export async function revokeInvite(db: Queryable, groupId: number, token: string, actor: Actor): Promise<boolean> {
  const result = await rows(
    db,
    `update group_invites set revoked = true
     where token = $1 and group_id = $2 and ${mayManage('$2', '$3', '$4')} returning token`,
    [token, groupId, actor.role === 'admin', actor.id],
  );
  return result.length > 0;
}

const deadInvite = () => new HttpError(410, 'This invite link has expired or was revoked. Ask for a new one.');

/** What an invite link is for. 404 if unknown, 410 if expired or revoked. */
export async function getInvitePreview(db: Queryable, token: string): Promise<InvitePreview> {
  const [row] = await rows<{ group_id: number; group_name: string; member_count: number; expires_at: Date | string; live: boolean }>(
    db,
    `select i.group_id, g.name as group_name, i.expires_at, not i.revoked and i.expires_at > now() as live,
            (select count(*) from group_members where group_id = i.group_id)::int as member_count
     from group_invites i join groups g on g.id = i.group_id where i.token = $1`,
    [token],
  );
  if (!row) throw notFound('Invite');
  if (!row.live) throw deadInvite();
  return { groupId: row.group_id, groupName: row.group_name, memberCount: row.member_count, expiresAt: iso(row.expires_at) };
}

/** Joins the invite's group as a member. Joining a group you're already in changes nothing. */
export async function acceptInvite(db: Queryable, token: string, userId: string): Promise<MyGroup> {
  const [row] = await rows<MyGroup>(
    db,
    `with i as (
       select group_id from group_invites where token = $1 and not revoked and expires_at > now()
     ), joined as (
       insert into group_members (group_id, user_id, role) select group_id, $2, 'member' from i
       on conflict (group_id, user_id) do nothing
     )
     select g.id, g.name, coalesce((select role from group_members where group_id = g.id and user_id = $2), 'member') as role
     from i join groups g on g.id = i.group_id`,
    [token, userId],
  );
  if (row) return row;
  await getInvitePreview(db, token); // 404 or 410
  throw deadInvite();
}
