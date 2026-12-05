import { useQuery } from '@tanstack/react-query';
import { fetchFactionAliases, fetchFactions, fetchPlayers, type PlayersFilter } from './api.js';

export const queryKeys = {
  factions: ['factions'] as const,
  factionAliases: ['factions', 'aliases'] as const,
  imports: ['imports'] as const,
  players: (filter: PlayersFilter = {}) => ['players', filter] as const,
  allPlayers: ['players'] as const,
  /** Under `players`, so anything that invalidates players refreshes it. */
  player: (id: number) => ['players', 'one', id] as const,
  games: ['games'] as const,
  /** Under `games`, so anything that invalidates games refreshes stats too. */
  stats: (kind: string, ...args: unknown[]) => ['games', 'stats', kind, ...args] as const,
  game: (id: number) => ['game', id] as const,
  users: ['users'] as const,
  groups: ['groups'] as const,
  group: (id: number) => ['groups', 'one', id] as const,
  groupInvites: (id: number) => ['groups', 'one', id, 'invites'] as const,
  /** Under `games`, so logging or deleting a game refreshes it. */
  duplicateGames: (groupId: number) => ['games', 'duplicates', groupId] as const,
  /** Under `groups`, so group changes refresh it. */
  adminGroups: ['groups', 'all'] as const,
  /** Not cached between visits: a preview is only good for the current mapping. */
  movePreview: (kind: 'move-in' | 'merge-in', ...args: unknown[]) => ['move-preview', kind, ...args] as const,
  invite: (token: string) => ['invite', token] as const,
  /** Per user, so signing in as someone else doesn't show the last person's groups. */
  myGroups: (userId: string) => ['groups', 'mine', userId] as const,
};

/** Factions change only through admin action, so they're cached for the session. */
export function useFactions() {
  return useQuery({ queryKey: queryKeys.factions, queryFn: fetchFactions, staleTime: Infinity });
}

/** All players, or one group's. */
export function usePlayers(groupId?: number) {
  return usePlayerList(groupId === undefined ? {} : { groupId });
}

export function usePlayerList(filter: PlayersFilter, enabled = true) {
  return useQuery({ queryKey: queryKeys.players(filter), queryFn: () => fetchPlayers(filter), enabled });
}

export function useFactionAliases() {
  return useQuery({ queryKey: queryKeys.factionAliases, queryFn: fetchFactionAliases, staleTime: Infinity });
}
