import { z } from 'zod';
import { gameSummarySchema } from './games.js';
import { groupIdSchema, type GroupRole } from './groups.js';

// Moving players from one group into another: "Move players into group" (a member of the target who
// owns the source) and an admin's "merge group into group". Both map each source player onto a
// player of the target group, or bring them in as a new player, and use the same write.

/** At most this many players per move. Rosters are far smaller. */
export const MOVE_PLAYERS_MAX = 500;

const playerIdSchema = z.number().int().positive();

/** One source player, and the target player they become (null: brought in as a new player). */
export const playerMoveSchema = z.object({
  playerId: playerIdSchema,
  intoPlayerId: playerIdSchema.nullable(),
});
export type PlayerMove = z.infer<typeof playerMoveSchema>;

const mappingsSchema = z
  .array(playerMoveSchema)
  .max(MOVE_PLAYERS_MAX, `At most ${MOVE_PLAYERS_MAX} players at a time`)
  .refine((m) => new Set(m.map((x) => x.playerId)).size === m.length, 'Each player can be listed only once');

/** Body of `POST /api/groups/:id/move-in` and its `/preview`. Players left out stay in the source group. */
export const moveInSchema = z.object({
  sourceGroupId: groupIdSchema,
  mappings: mappingsSchema.refine((m) => m.length > 0, 'Pick at least one player'),
});
export type MoveIn = z.infer<typeof moveInSchema>;

/** Body of `POST /api/admin/groups/:id/merge-in` and its `/preview`. Every source player must be mapped. */
export const mergeInSchema = z.object({
  sourceGroupId: groupIdSchema,
  mappings: mappingsSchema,
  /** Owners of the source group become owners of the target too. Otherwise they join as members. */
  keepOwners: z.boolean().default(false),
});
export type MergeIn = z.infer<typeof mergeInSchema>;
export type MergeInDraft = z.input<typeof mergeInSchema>;

/** Something that stops the move. `playerId` is the source player it's about, if any. */
export const moveProblemSchema = z.object({
  playerId: z.number().int().nullable(),
  message: z.string(),
});
export type MoveProblem = z.infer<typeof moveProblemSchema>;

/** A source game with some but not all of its players picked. It can't move, and its picked players can't either. */
export const blockingGameSchema = z.object({
  id: z.number().int(),
  playedOn: z.string().nullable(),
  /** Its players who weren't picked. */
  missing: z.array(z.object({ id: z.number().int(), name: z.string() })),
});
export type BlockingGame = z.infer<typeof blockingGameSchema>;

/** What a move does (preview) or did (commit). It can go ahead only with no problems and no blocking games. */
export const movePreviewSchema = z.object({
  /** Source players mapped onto a target player; they're deleted once their seats move. */
  merged: z.number().int(),
  /** Source players brought in as new players of the target group. */
  added: z.number().int(),
  /** Source games that move: those with every player picked. */
  games: z.number().int(),
  /** Group merges only: members of the source group who join the target. */
  members: z.number().int(),
  blocking: z.array(blockingGameSchema),
  problems: z.array(moveProblemSchema),
});
export type MovePreview = z.infer<typeof movePreviewSchema>;

/** `GET /api/groups/:id/duplicate-games`: games with the same date (or both undated) and the same seats. */
export const duplicateGamesSchema = z.array(z.object({ games: z.array(gameSummarySchema) }));
export type DuplicateGames = z.infer<typeof duplicateGamesSchema>;

/** Body of `POST /api/admin/groups/:id/members`: add a user to a group without an invite. */
export const addMemberSchema = z.object({ userId: z.uuid('Pick a user') });
export type AddMember = z.infer<typeof addMemberSchema>;

/** A row of `GET /api/admin/groups`. */
export const adminGroupSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  players: z.number().int(),
  games: z.number().int(),
  members: z.number().int(),
  /** Display names of its owners, to tell apart groups with the same name. */
  owners: z.array(z.string().nullable()),
});
export type AdminGroup = z.infer<typeof adminGroupSchema>;

type MaybeUser = { id: string; role: string } | null | undefined;

/** Who may move players from a source group into a target: a member of the target who owns the source, or an admin. */
export function canMoveInto(user: MaybeUser, targetRole: GroupRole | null | undefined, sourceRole: GroupRole | null | undefined): boolean {
  return !!user && (user.role === 'admin' || (!!targetRole && sourceRole === 'owner'));
}

/** The target player a source player matches by name (ignoring case and spaces at the ends), or null: add as new. */
export function defaultMoveTarget(name: string, targetPlayers: readonly { id: number; name: string }[]): number | null {
  const key = name.trim().toLowerCase();
  return targetPlayers.find((p) => p.name.trim().toLowerCase() === key)?.id ?? null;
}
