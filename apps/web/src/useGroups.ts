import type { GroupRole, MyGroup } from '@mecatol/shared';
import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { fetchMyGroups } from './api.js';
import { queryKeys } from './queries.js';
import { useMe } from './useMe.js';

// The selected group is remembered in this browser. An id the user isn't in (another account used
// this browser, or they left the group) falls back to their first group.

const STORAGE_KEY = 'selectedGroupId';
const listeners = new Set<() => void>();
// Also kept in memory, so switching still works where storage is blocked.
let selectedId = readStored();

function readStored(): number | null {
  try {
    return Number(localStorage.getItem(STORAGE_KEY)) || null;
  } catch {
    return null;
  }
}

export function selectGroup(id: number) {
  selectedId = id;
  try {
    localStorage.setItem(STORAGE_KEY, String(id));
  } catch {
    // Not remembered across reloads, that's all.
  }
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

/** The signed-in user's groups and the one picked in the header. Empty while signed out. */
export function useGroups() {
  const me = useMe();
  const userId = me.data?.id;
  const query = useQuery({
    queryKey: queryKeys.myGroups(userId ?? ''),
    queryFn: fetchMyGroups,
    enabled: userId !== undefined,
    staleTime: 5 * 60_000,
  });
  const storedId = useSyncExternalStore(subscribe, () => selectedId);
  const groups: readonly MyGroup[] = query.data ?? [];
  return {
    groups,
    selected: groups.find((g) => g.id === storedId) ?? groups[0],
    select: selectGroup,
    /** The user's role in a group; undefined if they aren't in it. */
    roleIn: (groupId: number | null | undefined): GroupRole | undefined => groups.find((g) => g.id === groupId)?.role,
    /** Signed in, and the groups haven't arrived yet. */
    loading: userId !== undefined && query.isPending,
    error: query.error,
  };
}

/**
 * A page's filter as the API should get it. `mine` means the selected group: it becomes `groupId`
 * when the user is in several, and is dropped while signed out so a shared link shows everything.
 * Fetch only once `ready`, so a `mine` link doesn't fetch twice.
 */
export function useScopedFilter<F extends { mine?: boolean | undefined; groupId?: number | undefined }>(filter: F): { query: F; ready: boolean } {
  const me = useMe();
  const { groups, selected, loading } = useGroups();
  if (!filter.mine) return { query: filter, ready: true };
  const ready = !me.isPending && !loading;
  if (!me.data) return { query: { ...filter, mine: undefined }, ready };
  if (groups.length > 1 && selected) return { query: { ...filter, mine: undefined, groupId: selected.id }, ready };
  return { query: filter, ready };
}

/** What the `mine` checkbox says. */
export function useMineLabel(): string {
  const { groups, selected } = useGroups();
  return groups.length > 1 && selected ? `Only ${selected.name}` : 'Only my games';
}
