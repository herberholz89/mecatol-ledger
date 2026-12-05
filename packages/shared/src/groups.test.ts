import { describe, expect, it } from 'vitest';
import {
  canClaimPlayer,
  canDeleteGame,
  canEditGame,
  canManageGroup,
  canManagePlayer,
  canRemoveMember,
  canUnclaimPlayer,
  groupBodySchema,
} from './groups.js';

const user = { id: 'a', role: 'user' };
const admin = { id: 'z', role: 'admin' };

describe('group permissions', () => {
  it('lets any member and admins edit games and manage players', () => {
    for (const can of [canEditGame, canManagePlayer]) {
      expect(can(user, 'member')).toBe(true);
      expect(can(user, 'owner')).toBe(true);
      expect(can(user, undefined)).toBe(false);
      expect(can(admin, undefined)).toBe(true);
      expect(can(null, undefined)).toBe(false);
    }
  });

  it('limits deleting a game to its logger (while a member), group owners and admins', () => {
    expect(canDeleteGame(user, 'member', 'a')).toBe(true);
    expect(canDeleteGame(user, 'member', 'b')).toBe(false);
    expect(canDeleteGame(user, 'owner', 'b')).toBe(true);
    expect(canDeleteGame(user, null, 'a')).toBe(false);
    expect(canDeleteGame(admin, null, 'b')).toBe(true);
    expect(canDeleteGame(null, null, 'a')).toBe(false);
  });

  it('limits removing a claim to the claimant, group owners and admins', () => {
    expect(canUnclaimPlayer(user, null, { userId: 'a' })).toBe(true);
    expect(canUnclaimPlayer(user, 'member', { userId: 'b' })).toBe(false);
    expect(canUnclaimPlayer(user, 'owner', { userId: 'b' })).toBe(true);
    expect(canUnclaimPlayer(admin, null, { userId: 'b' })).toBe(true);
    expect(canUnclaimPlayer(admin, null, { userId: null })).toBe(false);
  });

  it('lets owners and admins manage a group', () => {
    expect(canManageGroup(user, 'owner')).toBe(true);
    expect(canManageGroup(user, 'member')).toBe(false);
    expect(canManageGroup(user, null)).toBe(false);
    expect(canManageGroup(admin, null)).toBe(true);
    expect(canManageGroup(null, 'owner')).toBe(false);
  });

  it('lets members leave, and owners and admins remove anyone', () => {
    expect(canRemoveMember(user, 'member', 'a')).toBe(true);
    expect(canRemoveMember(user, 'member', 'b')).toBe(false);
    expect(canRemoveMember(user, null, 'a')).toBe(false);
    expect(canRemoveMember(user, 'owner', 'b')).toBe(true);
    expect(canRemoveMember(admin, null, 'b')).toBe(true);
  });

  it('limits claiming to members of the group and admins', () => {
    expect(canClaimPlayer(user, 'member')).toBe(true);
    expect(canClaimPlayer(user, null)).toBe(false);
    expect(canClaimPlayer(admin, null)).toBe(true);
  });
});

describe('group names', () => {
  it('trims and limits them', () => {
    expect(groupBodySchema.parse({ name: '  Home group ' })).toEqual({ name: 'Home group' });
    expect(groupBodySchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(groupBodySchema.safeParse({ name: 'x'.repeat(61) }).success).toBe(false);
  });
});
