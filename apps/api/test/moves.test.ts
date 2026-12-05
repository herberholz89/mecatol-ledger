import {
  createGameSchema,
  duplicateGamesSchema,
  gameDetailSchema,
  gameInputSchema,
  groupDetailSchema,
  movePreviewSchema,
  myGroupSchema,
  rosterPlayerSchema,
  type CreateGameDraft,
  type PlayerMove,
} from '@mecatol/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { createGame, updateGame } from '../src/db/games.js';
import { getPlayer, mergePlayers } from '../src/db/players.js';
import { closeTestPool, must, resetDatabase, TEST_DATABASE_URL, testDb, testPool } from './test-db.js';

// V2.3: moving players into a group (move-in), the admin's add-member and group merge, the
// duplicate-game finder, and game, import and player-merge writes that now lock their players.
// Real routes and SQL; Neon Auth is faked as in groups.test.ts.

vi.mock('../src/db/connections.js', async () => {
  const { testDb } = await import('./test-db.js');
  return { getDb: () => testDb() };
});

vi.mock('../src/db/users.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/db/users.js')>();
  const { testPool: pool } = await import('./test-db.js');
  return {
    ...original,
    upsertAppUser: async (_url: string, u: { id: string; email: string; isAdmin: boolean }) =>
      original.toAppUser((await pool().query(original.UPSERT_APP_USER_SQL, [u.id, u.email, u.isAdmin])).rows[0]),
  };
});

const USERS = {
  ana: '11111111-1111-4111-8111-111111111111',
  ben: '22222222-2222-4222-8222-222222222222',
  boss: '33333333-3333-4333-8333-333333333333',
  cleo: '44444444-4444-4444-8444-444444444444',
} as const;
type Who = keyof typeof USERS;

vi.mock('../src/auth/neon-auth.js', () => ({
  getNeonSession: async (_base: string, cookie: string) => {
    const id = /session_token=([\w-]+)/.exec(cookie)?.[1];
    const names: Record<string, string> = {
      '11111111-1111-4111-8111-111111111111': 'ana',
      '22222222-2222-4222-8222-222222222222': 'ben',
      '33333333-3333-4333-8333-333333333333': 'boss',
      '44444444-4444-4444-8444-444444444444': 'cleo',
    };
    const name = id && names[id];
    return name ? { user: { id, email: `${name}@example.com`, emailVerified: true }, setCookies: [] } : null;
  },
  proxyToNeonAuth: () => new Response(null, { status: 500 }),
}));

const env = { DATABASE_URL: 'postgres://unused', NEON_AUTH_BASE_URL: 'https://auth.test', ADMIN_EMAILS: 'boss@example.com', ASSETS: {} as Fetcher };

async function call(method: string, path: string, opts: { as?: Who; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.as) headers.cookie = `__Secure-neon-auth.session_token=${USERS[opts.as]}`;
  const res = await app.request(`/api${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as unknown) : null };
}

const appUser = (who: Who) => ({ id: USERS[who], email: `${who}@example.com`, displayName: null, role: 'user' as const, createdAt: new Date() });

describe.skipIf(!TEST_DATABASE_URL)('moving players between groups', () => {
  let factionIds: number[];
  const groupOf = {} as Record<Who, number>;

  const addPlayer = async (as: Who, groupId: number, name: string) => {
    const res = await call('POST', '/players', { as, body: { groupId, name } });
    expect(res.status).toBe(201);
    return rosterPlayerSchema.parse(res.body).id;
  };

  /** A game won by the first player, 10 points down to 4. */
  const game = (groupId: number, players: number[], playedOn: string | null = '2026-05-21'): CreateGameDraft => ({
    groupId,
    playedOn,
    vpTarget: 10,
    endedEarly: false,
    notes: null,
    seats: players.map((playerId, i) => ({ playerId, factionId: must(factionIds[i]), points: 10 - 2 * i })),
    winnerPlayerId: must(players[0]),
  });

  const logGame = async (as: Who, groupId: number, players: number[], playedOn?: string | null) => {
    const res = await call('POST', '/games', { as, body: game(groupId, players, playedOn) });
    expect(res.status).toBe(201);
    return gameDetailSchema.parse(res.body).id;
  };

  const groupIdOf = async (table: 'games' | 'players', id: number) =>
    (await testPool().query<{ group_id: number }>(`select group_id from ${table} where id = $1`, [id])).rows[0]?.group_id;

  const moveIn = (as: Who, target: number, sourceGroupId: number, mappings: PlayerMove[], preview = false) =>
    call('POST', `/groups/${target}/move-in${preview ? '/preview' : ''}`, { as, body: { sourceGroupId, mappings } });

  // Ana's group: Ana, Ben, Marc. Ben's personal group: Anna (Ana misspelled), Ben, Marc, Jess.
  let a: { ana: number; ben: number; marc: number };
  let b: { anna: number; ben: number; marc: number; jess: number };
  let gameInA: number, bigGameInB: number, smallGameInB: number;

  beforeAll(async () => {
    await resetDatabase();
    factionIds = (await testPool().query<{ id: number }>('select id from factions order by id limit 4')).rows.map((r) => r.id);
    for (const who of ['ana', 'ben', 'boss', 'cleo'] as const) {
      groupOf[who] = must(myGroupSchema.array().parse((await call('GET', '/groups?mine=true', { as: who })).body)[0]).id;
    }
    a = {
      ana: await addPlayer('ana', groupOf.ana, 'Ana'),
      ben: await addPlayer('ana', groupOf.ana, 'Ben'),
      marc: await addPlayer('ana', groupOf.ana, 'Marc'),
    };
    b = {
      anna: await addPlayer('ben', groupOf.ben, 'Anna'),
      ben: await addPlayer('ben', groupOf.ben, 'Ben'),
      marc: await addPlayer('ben', groupOf.ben, 'Marc'),
      jess: await addPlayer('ben', groupOf.ben, 'Jess'),
    };
    gameInA = await logGame('ana', groupOf.ana, [a.ana, a.ben]);
    bigGameInB = await logGame('ben', groupOf.ben, [b.anna, b.ben, b.marc], '2026-06-01');
    smallGameInB = await logGame('ben', groupOf.ben, [b.jess, b.ben], null);
    // Ben joins Ana's group (as an invite link would).
    await testPool().query("insert into group_members (group_id, user_id, role) values ($1, $2, 'member')", [groupOf.ana, USERS.ben]);
  });

  // Whatever the tests did, every seat's player must be in the same group as its game.
  afterAll(async () => {
    const { rows } = await testPool().query(
      `select gp.game_id, gp.player_id from game_players gp join games g on g.id = gp.game_id join players p on p.id = gp.player_id
       where p.group_id is distinct from g.group_id`,
    );
    await closeTestPool();
    expect(rows).toEqual([]);
  });

  describe('move-in', () => {
    const all = (): PlayerMove[] => [
      { playerId: b.anna, intoPlayerId: a.ana },
      { playerId: b.ben, intoPlayerId: a.ben },
      { playerId: b.marc, intoPlayerId: a.marc },
      { playerId: b.jess, intoPlayerId: null },
    ];

    it('needs membership of the target and ownership of the source', async () => {
      const one = [{ playerId: b.jess, intoPlayerId: null }];
      expect((await moveIn('ben', groupOf.ana, groupOf.ben, one, true)).status).toBe(200);
      expect((await call('POST', `/groups/${groupOf.ana}/move-in`, { body: { sourceGroupId: groupOf.ben, mappings: one } })).status).toBe(401);
      // Cleo owns no source here and isn't in Ana's group.
      expect((await moveIn('cleo', groupOf.ana, groupOf.ben, one, true)).status).toBe(403);
      // Ana is in her group but doesn't own Ben's.
      expect((await moveIn('ana', groupOf.ana, groupOf.ben, one, true)).status).toBe(403);
      expect((await moveIn('ben', groupOf.ana, groupOf.ana, one, true)).status).toBe(400);
      expect((await moveIn('ben', groupOf.ana, groupOf.ben, [], true)).status).toBe(400);
      expect((await moveIn('boss', groupOf.ana, 99999, one, true)).status).toBe(404);
    });

    it('lists games with only some players picked as blocking, and refuses to move', async () => {
      const picked = all().slice(0, 3); // without Jess, who played the small game with Ben
      const res = await moveIn('ben', groupOf.ana, groupOf.ben, picked, true);
      expect(res.status).toBe(200);
      const preview = movePreviewSchema.parse(res.body);
      expect(preview).toMatchObject({ merged: 3, added: 0, games: 1, members: 0, problems: [] });
      expect(preview.blocking).toEqual([{ id: smallGameInB, playedOn: null, missing: [{ id: b.jess, name: 'Jess' }] }]);

      const refused = await moveIn('ben', groupOf.ana, groupOf.ben, picked);
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: expect.stringContaining('only some of its players') as unknown });
      expect(await groupIdOf('players', b.anna)).toBe(groupOf.ben);
    });

    it('flags name collisions, players who shared a game, and colliding claims', async () => {
      const problemsOf = async (mappings: PlayerMove[]) =>
        movePreviewSchema.parse((await moveIn('ben', groupOf.ana, groupOf.ben, mappings, true)).body).problems;

      // Marc as a new player, but Ana's group has a Marc.
      expect(await problemsOf(all().map((m) => (m.playerId === b.marc ? { ...m, intoPlayerId: null } : m)))).toEqual([
        { playerId: b.marc, message: expect.stringContaining('already has a player named Marc') as unknown },
      ]);
      // Jess and Ben both onto Ana's Ben, but they played together.
      expect(await problemsOf(all().map((m) => (m.playerId === b.jess ? { ...m, intoPlayerId: a.ben } : m)))).toEqual([
        { playerId: expect.any(Number) as unknown, message: expect.stringContaining('played in the same game') as unknown },
      ]);
      // Anna claimed by Cleo, Ana claimed by Ana.
      await testPool().query('update players set user_id = $2 where id = $1', [b.anna, USERS.cleo]);
      await testPool().query('update players set user_id = $2 where id = $1', [a.ana, USERS.ana]);
      expect(await problemsOf(all())).toEqual([{ playerId: b.anna, message: expect.stringContaining('claimed by different accounts') as unknown }]);
      expect((await moveIn('ben', groupOf.ana, groupOf.ben, all())).status).toBe(409);
      await testPool().query('update players set user_id = null where id = $1', [b.anna]);
    });

    it('moves seats onto mapped players, brings in new ones, moves the games and the claim', async () => {
      // Ben claimed himself in his own group; the claim moves onto Ana's Ben.
      await testPool().query('update players set user_id = $2 where id = $1', [b.ben, USERS.ben]);
      const res = await moveIn('ben', groupOf.ana, groupOf.ben, all());
      expect(res.status).toBe(200);
      expect(movePreviewSchema.parse(res.body)).toMatchObject({ merged: 3, added: 1, games: 2, blocking: [], problems: [] });

      for (const id of [b.anna, b.ben, b.marc]) expect(await getPlayer(testDb(), id)).toBeUndefined();
      expect(await groupIdOf('players', b.jess)).toBe(groupOf.ana);
      expect(await groupIdOf('games', bigGameInB)).toBe(groupOf.ana);
      expect(await groupIdOf('games', smallGameInB)).toBe(groupOf.ana);
      const big = gameDetailSchema.parse((await call('GET', `/games/${bigGameInB}`)).body);
      expect(big.seats.map((s) => s.player.id).sort()).toEqual([a.ana, a.ben, a.marc].sort());
      expect(big.winner.player).toEqual({ id: a.ana, name: 'Ana' });
      expect(must(await getPlayer(testDb(), a.ben)).userId).toBe(USERS.ben);
      expect(groupDetailSchema.parse((await call('GET', `/groups/${groupOf.ben}`)).body)).toMatchObject({ players: 0, games: 0 });
      // Ben's personal group stays, empty.
      expect((await call('GET', `/players?groupId=${groupOf.ana}`)).body).toHaveLength(4);
    });

    it('reports players that are no longer in the source group', async () => {
      const res = await moveIn('ben', groupOf.ana, groupOf.ben, [{ playerId: b.jess, intoPlayerId: null }], true);
      expect(movePreviewSchema.parse(res.body).problems).toEqual([
        { playerId: b.jess, message: expect.stringContaining('no longer in') as unknown },
      ]);
    });
  });

  describe('duplicate games', () => {
    it('finds games with the same date and seats, for members and admins', async () => {
      const copy = await logGame('ben', groupOf.ana, [a.ana, a.ben]);
      // Same seats, different date: not a duplicate.
      await logGame('ana', groupOf.ana, [a.ana, a.ben], '2026-05-22');
      const res = await call('GET', `/groups/${groupOf.ana}/duplicate-games`, { as: 'ana' });
      expect(res.status).toBe(200);
      const sets = duplicateGamesSchema.parse(res.body);
      expect(sets.map((s) => s.games.map((g) => g.id))).toEqual([[gameInA, copy]]);
      expect((await call('GET', `/groups/${groupOf.ana}/duplicate-games`, { as: 'boss' })).status).toBe(200);
      expect((await call('GET', `/groups/${groupOf.ana}/duplicate-games`, { as: 'cleo' })).status).toBe(403);
      expect((await call('GET', `/groups/${groupOf.ana}/duplicate-games`)).status).toBe(401);
      // Ben logged the copy, so he can delete it; then nothing is flagged.
      expect((await call('DELETE', `/games/${copy}`, { as: 'ben' })).status).toBe(204);
      expect((await call('GET', `/groups/${groupOf.ana}/duplicate-games`, { as: 'ana' })).body).toEqual([]);
    });
  });

  describe('admin tools', () => {
    it('adds a user to a group without an invite', async () => {
      const add = (as: Who, userId: string, groupId = groupOf.ana) => call('POST', `/admin/groups/${groupId}/members`, { as, body: { userId } });
      expect((await add('ana', USERS.cleo)).status).toBe(403);
      expect((await add('boss', '55555555-5555-4555-8555-555555555555')).status).toBe(404);
      expect((await add('boss', USERS.cleo, 99999)).status).toBe(404);
      expect((await add('boss', 'not-a-uuid')).status).toBe(400);
      const res = await add('boss', USERS.cleo);
      expect(res.status).toBe(200);
      expect(groupDetailSchema.parse(res.body).members.find((m) => m.userId === USERS.cleo)?.role).toBe('member');
      expect((await add('boss', USERS.cleo)).status).toBe(200);
      expect((await testPool().query('select 1 from group_members where group_id = $1 and user_id = $2', [groupOf.ana, USERS.cleo])).rows).toHaveLength(1);
      // Ana is already an owner there; adding her changes nothing.
      await add('boss', USERS.ana);
      expect((await testPool().query("select role from group_members where group_id = $1 and user_id = $2", [groupOf.ana, USERS.ana])).rows).toEqual([
        { role: 'owner' },
      ]);
    });

    it('lists every group for admins', async () => {
      expect((await call('GET', '/admin/groups', { as: 'ana' })).status).toBe(403);
      const res = await call('GET', '/admin/groups', { as: 'boss' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(4);
    });

    it('merges a whole group into another and deletes it', async () => {
      // Cleo's group: Marc (the same person as Ana's Marc) and Zoe, with one game.
      const cleoMarc = await addPlayer('cleo', groupOf.cleo, 'marc');
      const zoe = await addPlayer('cleo', groupOf.cleo, 'Zoe');
      const cleoGame = await logGame('cleo', groupOf.cleo, [zoe, cleoMarc]);
      await call('POST', `/groups/${groupOf.cleo}/invites`, { as: 'cleo' });
      const target = groupOf.boss; // Boss's group: empty, Boss is its owner.
      await testPool().query('update players set group_id = $1 where group_id = $2', [target, groupOf.ana]);
      await testPool().query('update games set group_id = $1 where group_id = $2', [target, groupOf.ana]);
      const mapping = [
        { playerId: cleoMarc, intoPlayerId: a.marc },
        { playerId: zoe, intoPlayerId: null },
      ];
      const merge = (as: Who, mappings: PlayerMove[], preview = false) =>
        call('POST', `/admin/groups/${target}/merge-in${preview ? '/preview' : ''}`, { as, body: { sourceGroupId: groupOf.cleo, mappings, keepOwners: true } });

      expect((await merge('ana', mapping, true)).status).toBe(403);
      // Every player must be mapped.
      const partial = movePreviewSchema.parse((await merge('boss', mapping.slice(0, 1), true)).body);
      expect(partial.problems).toEqual([{ playerId: null, message: expect.stringContaining('Map every one') as unknown }]);
      expect((await merge('boss', mapping.slice(0, 1))).status).toBe(409);

      const preview = movePreviewSchema.parse((await merge('boss', mapping, true)).body);
      expect(preview).toMatchObject({ merged: 1, added: 1, games: 1, members: 1, blocking: [], problems: [] });
      const res = await merge('boss', mapping);
      expect(res.status).toBe(200);

      expect((await call('GET', `/groups/${groupOf.cleo}`)).status).toBe(404);
      expect((await testPool().query('select 1 from group_invites where group_id = $1', [groupOf.cleo])).rows).toEqual([]);
      expect(await groupIdOf('games', cleoGame)).toBe(target);
      expect(await groupIdOf('players', zoe)).toBe(target);
      expect(await getPlayer(testDb(), cleoMarc)).toBeUndefined();
      // Cleo owned her group, and "keep owners" was ticked.
      const detail = groupDetailSchema.parse((await call('GET', `/groups/${target}`)).body);
      expect(detail.members.map((m) => [m.userId, m.role]).sort()).toEqual(
        [
          [USERS.boss, 'owner'],
          [USERS.cleo, 'owner'],
        ].sort(),
      );
      expect((await call('POST', `/admin/groups/${target}/merge-in`, { as: 'boss', body: { sourceGroupId: target, mappings: [] } })).status).toBe(400);
    });
  });

  describe('writes that race a move', () => {
    // From here everything is in Boss's group (see the merge above).
    let group: number;
    beforeAll(async () => {
      group = groupOf.boss;
    });

    /** Runs `move` once, right after the first query (the write's checks) and before the write. */
    const moveAfterChecks = (move: () => Promise<unknown>) => {
      const db = testDb();
      let moved = false;
      const after = async () => {
        if (!moved) {
          moved = true;
          await move();
        }
      };
      return {
        query: async (text: string, values?: unknown[]) => {
          const result = await db.query(text, values);
          await after();
          return result;
        },
        batch: async (statements: Parameters<typeof db.batch>[0]) => {
          await after();
          return db.batch(statements);
        },
      };
    };
    const movePlayer = (id: number, to: number) => () => testPool().query('update players set group_id = $2 where id = $1', [id, to]);

    it('createGame refuses a player moved after the checks', async () => {
      const db = moveAfterChecks(movePlayer(a.marc, groupOf.ben));
      const input = createGameSchema.parse(game(group, [a.ana, a.marc]));
      await expect(createGame(db, { ...appUser('boss'), role: 'admin' }, input)).rejects.toMatchObject({ status: 409 });
      await movePlayer(a.marc, group)();
    });

    it('createGame waits for a move in progress and then refuses', async () => {
      const client = await testPool().connect();
      try {
        await client.query('begin');
        await client.query('update players set group_id = $2 where id = $1', [a.marc, groupOf.ben]);
        const input = createGameSchema.parse(game(group, [a.ana, a.marc]));
        const pending = createGame(testDb(), { ...appUser('boss'), role: 'admin' }, input);
        const settled = pending.then(
          () => 'saved',
          (err: unknown) => (err as { status?: number }).status,
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
        await client.query('commit');
        expect(await settled).toBe(409);
      } finally {
        client.release();
      }
      await movePlayer(a.marc, group)();
    });

    it('updateGame refuses a player moved after the checks and changes nothing', async () => {
      const db = moveAfterChecks(movePlayer(a.marc, groupOf.ben));
      const input = gameInputSchema.parse({ ...game(group, [a.ana, a.marc]), notes: 'edited' });
      await expect(updateGame(db, gameInA, { ...appUser('boss'), role: 'admin' }, input)).rejects.toMatchObject({ status: 409 });
      const after = gameDetailSchema.parse((await call('GET', `/games/${gameInA}`)).body);
      expect(after.notes).toBeNull();
      expect(after.seats.map((s) => s.player.id).sort()).toEqual([a.ana, a.ben].sort());
      await movePlayer(a.marc, group)();
    });

    it('an import refuses a player moved after the checks', async () => {
      const before = (await testPool().query('select count(*)::int as n from games')).rows[0] as { n: number };
      const { createImport } = await import('../src/db/imports.js');
      const db = moveAfterChecks(movePlayer(a.marc, groupOf.ben));
      await expect(
        createImport(db, { ...appUser('boss'), role: 'admin' }, {
          groupId: group,
          sourceName: 'sheet.xlsx',
          games: [
            {
              playedOn: null,
              vpTarget: 10,
              endedEarly: false,
              notes: null,
              winner: 0,
              seats: [
                { player: { id: a.ana }, factionId: must(factionIds[0]), points: 10 },
                { player: { id: a.marc }, factionId: must(factionIds[1]), points: 5 },
              ],
            },
          ],
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await testPool().query('select count(*)::int as n from games')).rows[0]).toEqual(before);
      expect((await testPool().query('select 1 from import_batches')).rows).toEqual([]);
      await movePlayer(a.marc, group)();
    });

    it('a player merge refuses when one of them moved after the checks', async () => {
      const from = must(await getPlayer(testDb(), a.marc));
      const into = must(await getPlayer(testDb(), a.ben));
      const db = moveAfterChecks(movePlayer(a.marc, groupOf.ben));
      await expect(mergePlayers(db, from, into)).rejects.toMatchObject({ status: 409 });
      expect(await getPlayer(testDb(), a.marc)).toMatchObject({ groupId: groupOf.ben });
      await movePlayer(a.marc, group)();
    });
  });
});
