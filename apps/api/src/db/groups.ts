import type { GroupRole, MyGroup } from '@mecatol/shared';
import { HttpError } from '../http-error.js';
import { rows, type Db, type Queryable } from './sql.js';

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
