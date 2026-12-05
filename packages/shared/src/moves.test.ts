import { describe, expect, it } from 'vitest';
import { canMoveInto, defaultMoveTarget, mergeInSchema, moveInSchema } from './moves.js';

const user = { id: 'a', role: 'user' };
const admin = { id: 'z', role: 'admin' };

describe('moving players between groups', () => {
  it('needs membership of the target and ownership of the source, unless admin', () => {
    expect(canMoveInto(user, 'member', 'owner')).toBe(true);
    expect(canMoveInto(user, 'owner', 'owner')).toBe(true);
    expect(canMoveInto(user, 'member', 'member')).toBe(false);
    expect(canMoveInto(user, undefined, 'owner')).toBe(false);
    expect(canMoveInto(admin, undefined, undefined)).toBe(true);
    expect(canMoveInto(null, 'owner', 'owner')).toBe(false);
  });

  it('matches a target player by name, ignoring case and spaces at the ends', () => {
    const target = [
      { id: 1, name: 'Ana' },
      { id: 2, name: 'Ben ' },
    ];
    expect(defaultMoveTarget('ana', target)).toBe(1);
    expect(defaultMoveTarget(' BEN', target)).toBe(2);
    expect(defaultMoveTarget('Anna', target)).toBeNull();
  });

  it('validates move-in and merge bodies', () => {
    const one = [{ playerId: 1, intoPlayerId: null }];
    expect(moveInSchema.safeParse({ sourceGroupId: 2, mappings: one }).success).toBe(true);
    expect(moveInSchema.safeParse({ sourceGroupId: 2, mappings: [] }).success).toBe(false);
    expect(moveInSchema.safeParse({ sourceGroupId: 2, mappings: [...one, { playerId: 1, intoPlayerId: 5 }] }).success).toBe(false);
    // A group without players can still be merged (its members move and it's deleted).
    expect(mergeInSchema.parse({ sourceGroupId: 2, mappings: [] })).toEqual({ sourceGroupId: 2, mappings: [], keepOwners: false });
  });
});
