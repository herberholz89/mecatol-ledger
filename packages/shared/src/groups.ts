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

export const GROUP_NAME_MAX = 60;
export const groupNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a group name')
  .max(GROUP_NAME_MAX, `At most ${GROUP_NAME_MAX} characters`);

/** Body of `POST /api/groups` and `PATCH /api/groups/:id`. */
export const groupBodySchema = z.object({ name: groupNameSchema });
export type GroupBody = z.infer<typeof groupBodySchema>;

/** Body of `PATCH /api/groups/:id/members/:userId`. */
export const updateMemberSchema = z.object({ role: z.enum(GROUP_ROLES, 'Pick owner or member') });
export type UpdateMember = z.infer<typeof updateMemberSchema>;

export const groupMemberSchema = z.object({
  userId: z.string(),
  displayName: z.string().nullable(),
  role: z.enum(GROUP_ROLES),
  joinedAt: z.string(),
});
export type GroupMember = z.infer<typeof groupMemberSchema>;

/** `GET /api/groups/:id`. Public, like the games and players in it. */
export const groupDetailSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  createdAt: z.string(),
  players: z.number().int(),
  games: z.number().int(),
  /** Owners first, then by when they joined. */
  members: z.array(groupMemberSchema),
});
export type GroupDetail = z.infer<typeof groupDetailSchema>;

/** Days an invite link works for. */
export const INVITE_DAYS = 7;

/** An open invite link, for the group's owners (`GET`/`POST /api/groups/:id/invites`). */
export const groupInviteSchema = z.object({
  token: z.string(),
  /** The full `/join/:token` link. */
  url: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
  createdByName: z.string().nullable(),
});
export type GroupInvite = z.infer<typeof groupInviteSchema>;

/** `GET /api/invites/:token`. Public: anyone with the link sees which group it's for. */
export const invitePreviewSchema = z.object({
  groupId: z.number().int(),
  groupName: z.string(),
  memberCount: z.number().int(),
  expiresAt: z.string(),
});
export type InvitePreview = z.infer<typeof invitePreviewSchema>;

/** Invite tokens are 128 random bits in base64url: 22 characters. */
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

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

/** Who may rename a group, manage invite links and change members' roles: its owners, or an admin. */
export function canManageGroup(user: MaybeUser, groupRole: MaybeGroupRole): boolean {
  return !!user && (user.role === 'admin' || groupRole === 'owner');
}

/** Who may take someone out of a group: its owners, an admin, or the member themselves (leaving). */
export function canRemoveMember(user: MaybeUser, groupRole: MaybeGroupRole, memberId: string): boolean {
  return !!user && (canManageGroup(user, groupRole) || (user.id === memberId && !!groupRole));
}

/** Who may claim a player ("This is me"): a member of the player's group, or an admin. */
export function canClaimPlayer(user: MaybeUser, groupRole: MaybeGroupRole): boolean {
  return !!user && (user.role === 'admin' || !!groupRole);
}
