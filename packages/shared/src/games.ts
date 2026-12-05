import { z } from 'zod';
import { EXPANSIONS } from './factions.js';
import { groupFilterShape, groupIdSchema } from './groups.js';

// ---------------------------------------------------------------------------------------------
// Limits (mirrored by database checks in apps/api/src/db/schema.ts)
// ---------------------------------------------------------------------------------------------

export const PLAYER_NAME_MAX = 40;
export const NOTES_MAX = 2000;
export const MIN_SEATS = 2;
export const MAX_SEATS = 8;
export const VP_TARGET_MIN = 1;
export const VP_TARGET_MAX = 20;
export const POINTS_MAX = 99;

const id = (message: string) => z.number({ error: message }).int(message).positive(message);

// ---------------------------------------------------------------------------------------------
// Factions
// ---------------------------------------------------------------------------------------------

export const factionSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  expansion: z.enum(EXPANSIONS),
  archived: z.boolean(),
});
export type Faction = z.infer<typeof factionSchema>;

export const EXPANSION_LABELS: Readonly<Record<(typeof EXPANSIONS)[number], string>> = {
  base: 'Base game',
  pok: 'Prophecy of Kings',
  codex: 'Codex',
  thunders_edge: "Thunder's Edge",
};

// ---------------------------------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------------------------------

export const playerNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a name')
  .max(PLAYER_NAME_MAX, `At most ${PLAYER_NAME_MAX} characters`);

/** Body of `POST /api/players`. You must be in the group. */
export const createPlayerSchema = z.object({ groupId: groupIdSchema, name: playerNameSchema });
export type CreatePlayer = z.infer<typeof createPlayerSchema>;

/** Body of `PATCH /api/players/:id`: rename and/or archive. */
export const updatePlayerSchema = z
  .object({ name: playerNameSchema.optional(), archived: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.archived !== undefined, 'Nothing to change');
export type UpdatePlayer = z.infer<typeof updatePlayerSchema>;

export const playerSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  archived: z.boolean(),
  /** Who added the player (app_users id). Decides nothing; the group does. */
  createdBy: z.uuid(),
  /** The group the player belongs to. Null only for rows written by the code before groups (until 0007). */
  groupId: z.number().int().nullable(),
  /** Tells apart players with the same name in different groups. */
  groupName: z.string().nullable(),
});
export type Player = z.infer<typeof playerSchema>;

/** A player as `/api/players` returns it: who claimed it and how many games it's in. */
export const rosterPlayerSchema = playerSchema.extend({
  /** The account that claimed this player ("This is me"), if any. */
  userId: z.uuid().nullable(),
  claimedByName: z.string().nullable(),
  /** Seats in games. Only players with none can be deleted. */
  games: z.number().int(),
});
export type RosterPlayer = z.infer<typeof rosterPlayerSchema>;

/** Query of `GET /api/players`. `mine` (players in your groups) needs a session. */
export const playersQuerySchema = z.object({
  mine: z.stringbool().optional(),
  groupId: z.coerce.number().int().positive().optional(),
  createdBy: z.uuid().optional(),
  /** The player an account claimed (at most one). */
  claimedBy: z.uuid().optional(),
});

/** Body of `POST /api/players/:id/merge`: moves the player's seats into another player in the same group. */
export const mergePlayerSchema = z.object({ intoPlayerId: z.number().int().positive('Pick a player') });
export type MergePlayer = z.infer<typeof mergePlayerSchema>;

// ---------------------------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------------------------

/** `YYYY-MM-DD` that is a real calendar date. */
export const isoDateSchema = z.iso.date('Enter a valid date');

export const seatInputSchema = z.object({
  playerId: id('Pick a player'),
  factionId: id('Pick a faction'),
  points: z
    .number({ error: 'Enter points' })
    .int('Whole points only')
    .min(0, 'At least 0')
    .max(POINTS_MAX, `At most ${POINTS_MAX}`),
});
export type SeatInput = z.infer<typeof seatInputSchema>;

/** Players tied for the most points. Empty when there are no seats. */
export function topScorers(seats: readonly { playerId: number; points: number }[]): number[] {
  const scored = seats.filter((s) => Number.isFinite(s.points));
  if (scored.length === 0) return [];
  const top = Math.max(...scored.map((s) => s.points));
  return scored.filter((s) => s.points === top).map((s) => s.playerId);
}

export interface RuleSeat {
  /** Identifies the player: two seats with the same key are the same player. */
  playerKey: string | number;
  factionId: number;
  points: number;
}

export interface RuleIssue {
  /** The seat the issue is about; undefined for the winner. */
  seat?: number;
  field: 'player' | 'faction' | 'winner';
  message: string;
}

/**
 * The domain rules shared by logged and imported games: no player or faction twice, the winner has
 * the most points, and a tie for the most points only when the game ended early. `winner` is a seat
 * index (-1 when the winner isn't one of the seats). Seat count is checked by the schemas.
 */
export function gameRuleIssues(seats: readonly RuleSeat[], winner: number, endedEarly: boolean): RuleIssue[] {
  const issues: RuleIssue[] = [];
  const seenPlayers = new Set<string | number>();
  const seenFactions = new Set<number>();
  seats.forEach((seat, i) => {
    if (seenPlayers.has(seat.playerKey)) issues.push({ seat: i, field: 'player', message: 'This player is already in the game' });
    if (seenFactions.has(seat.factionId)) issues.push({ seat: i, field: 'faction', message: 'This faction is already in the game' });
    seenPlayers.add(seat.playerKey);
    seenFactions.add(seat.factionId);
  });

  const winnerSeat = seats[winner];
  if (!winnerSeat) {
    issues.push({ field: 'winner', message: 'The winner must be one of the players' });
    return issues;
  }
  const top = Math.max(...seats.map((s) => s.points));
  const tied = seats.filter((s) => s.points === top).length;
  if (winnerSeat.points !== top) {
    issues.push({ field: 'winner', message: 'The winner must have the most points' });
  } else if (tied > 1 && !endedEarly) {
    issues.push({ field: 'winner', message: 'A tie for the most points is only allowed when the game ended early' });
  }
  return issues;
}

/** Fields every game has, logged or imported. */
export const gameFieldsShape = {
  playedOn: isoDateSchema.nullable(),
  vpTarget: z
    .number({ error: 'Enter a VP target' })
    .int()
    .min(VP_TARGET_MIN, `At least ${VP_TARGET_MIN}`)
    .max(VP_TARGET_MAX, `At most ${VP_TARGET_MAX}`),
  endedEarly: z.boolean(),
  notes: z
    .string()
    .trim()
    .max(NOTES_MAX, `At most ${NOTES_MAX} characters`)
    .nullable()
    .transform((v) => (v ? v : null)),
};

export const seatsArraySchema = <T extends z.ZodType>(seat: T) =>
  z
    .array(seat)
    .min(MIN_SEATS, `At least ${MIN_SEATS} players`)
    .max(MAX_SEATS, `At most ${MAX_SEATS} players`);

/**
 * Body of `PUT /api/games/:id`, and of `POST /api/games` with a group (createGameSchema). Enforces the domain rules:
 * 2–8 seats, no player or faction twice, exactly one winner who has the most points,
 * and a tie for the most points only when the game ended early.
 */
export const gameInputSchema = z
  .object({
    ...gameFieldsShape,
    seats: seatsArraySchema(seatInputSchema),
    winnerPlayerId: id('Pick the winner'),
  })
  .superRefine((game, ctx) => {
    const seats = game.seats.map((s) => ({ playerKey: s.playerId, factionId: s.factionId, points: s.points }));
    const winner = game.seats.findIndex((s) => s.playerId === game.winnerPlayerId);
    for (const issue of gameRuleIssues(seats, winner, game.endedEarly)) {
      const path =
        issue.seat === undefined
          ? ['winnerPlayerId']
          : ['seats', issue.seat, issue.field === 'player' ? 'playerId' : 'factionId'];
      ctx.addIssue({ code: 'custom', path, message: issue.message });
    }
  });
export type GameInput = z.infer<typeof gameInputSchema>;
export type GameInputDraft = z.input<typeof gameInputSchema>;

/** Body of `POST /api/games`. You must be in the group. Editing never moves a game to another group. */
export const createGameSchema = gameInputSchema.safeExtend({ groupId: groupIdSchema });
export type CreateGame = z.infer<typeof createGameSchema>;
export type CreateGameDraft = z.input<typeof createGameSchema>;

/** Query of `GET /api/games`. `mine` and `me` need a session. */
export const gamesQuerySchema = z
  .object({
    playerId: z.coerce.number().int().positive().optional(),
    factionId: z.coerce.number().int().positive().optional(),
    playerCount: z.coerce.number().int().min(MIN_SEATS).max(MAX_SEATS).optional(),
    from: isoDateSchema.optional(),
    to: isoDateSchema.optional(),
    ...groupFilterShape,
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { path: ['to'], message: '"To" must be on or after "From"' });
export type GamesQuery = z.infer<typeof gamesQuerySchema>;

const personRef = z.object({ id: z.number().int(), name: z.string() });
const userRef = z.object({ id: z.uuid(), displayName: z.string().nullable() });

export const gameSummarySchema = z.object({
  id: z.number().int(),
  playedOn: isoDateSchema.nullable(),
  vpTarget: z.number().int(),
  endedEarly: z.boolean(),
  playerCount: z.number().int(),
  pointSpread: z.number().int(),
  winner: z.object({ player: personRef, faction: personRef, points: z.number().int() }),
  createdBy: userRef,
  createdAt: z.string(),
});
export type GameSummary = z.infer<typeof gameSummarySchema>;

export const gamesPageSchema = z.object({
  games: z.array(gameSummarySchema),
  /** Pass as `offset` to load the next page; null on the last page. */
  nextOffset: z.number().int().nullable(),
});
export type GamesPage = z.infer<typeof gamesPageSchema>;

export const gameSeatSchema = z.object({
  player: personRef.extend({ archived: z.boolean() }),
  faction: personRef.extend({ archived: z.boolean() }),
  points: z.number().int(),
  isWinner: z.boolean(),
});
export type GameSeat = z.infer<typeof gameSeatSchema>;

export const gameDetailSchema = gameSummarySchema.extend({
  notes: z.string().nullable(),
  /** Null only for games written by the code before groups (until 0007). */
  group: personRef.nullable(),
  updatedAt: z.string(),
  /** Who last edited the game; null if nobody has (edits before groups weren't recorded). */
  updatedBy: userRef.nullable(),
  /** Highest points first. */
  seats: z.array(gameSeatSchema),
});
export type GameDetail = z.infer<typeof gameDetailSchema>;
