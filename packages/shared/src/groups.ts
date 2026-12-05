import { z } from 'zod';

// A group is a roster: its members share its players and games. Every user has a personal group.

export const GROUP_ROLES = ['owner', 'member'] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

export const groupIdSchema = z.number({ error: 'Pick a group' }).int('Pick a group').positive('Pick a group');

/** Query filters shared by the games list and every stats route. `mine` and `me` need a session. */
export const groupFilterShape = {
  /** One group's games. */
  groupId: z.coerce.number().int().positive().optional(),
  /** Games in any group you're in. */
  mine: z.stringbool().optional(),
  /** Games (or seats, in stats) played by a player you claimed. */
  me: z.stringbool().optional(),
};

/** A group you're in, as `GET /api/groups?mine=true` returns it. */
export const myGroupSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  role: z.enum(GROUP_ROLES),
});
export type MyGroup = z.infer<typeof myGroupSchema>;

/** Query of `GET /api/groups`. Only your own groups can be listed for now. */
export const groupsQuerySchema = z.object({ mine: z.literal('true', 'Only mine=true is supported') });

type MaybeUser = { id: string; role: string } | null | undefined;
/** The user's role in the group that owns the game or player; null or undefined when they aren't in it. */
type MaybeGroupRole = GroupRole | null | undefined;

/** Who may edit a game: any member of its group, or an admin. */
export function canEditGame(user: MaybeUser, groupRole: MaybeGroupRole): boolean {
  return !!user && (user.role === 'admin' || !!groupRole);
}

/** Who may delete a game: the member who logged it, a group owner, or an admin. */
export function canDeleteGame(user: MaybeUser, groupRole: MaybeGroupRole, createdBy: string): boolean {
  return !!user && (user.role === 'admin' || groupRole === 'owner' || (groupRole === 'member' && user.id === createdBy));
}

/** Who may rename, archive, merge or delete a player: any member of its group, or an admin. */
export function canManagePlayer(user: MaybeUser, groupRole: MaybeGroupRole): boolean {
  return !!user && (user.role === 'admin' || !!groupRole);
}

/** Who may remove a player's claim: the claimant, a group owner, or an admin. */
export function canUnclaimPlayer(user: MaybeUser, groupRole: MaybeGroupRole, player: { userId: string | null }): boolean {
  return !!user && player.userId !== null && (player.userId === user.id || groupRole === 'owner' || user.role === 'admin');
}
