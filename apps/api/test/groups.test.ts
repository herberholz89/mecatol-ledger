import {
  createdImportSchema,
  gameDetailSchema,
  gamesPageSchema,
  myGroupSchema,
  rosterPlayerSchema,
  statsOverviewSchema,
  type CreateGameDraft,
} from '@mecatol/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { UPDATE_DISPLAY_NAME_SQL } from '../src/db/users.js';
import { closeTestPool, must, resetDatabase, TEST_DATABASE_URL, testPool } from './test-db.js';

// Groups: personal groups, and what members, owners, outsiders and admins may do. Ben joins Ana's
// group by SQL, since invites come in V2.2. Real routes and SQL; Neon Auth is faked as in games.test.ts.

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
} as const;
type Who = keyof typeof USERS;

vi.mock('../src/auth/neon-auth.js', () => ({
  getNeonSession: async (_base: string, cookie: string) => {
    const id = /session_token=([\w-]+)/.exec(cookie)?.[1];
    const names: Record<string, string> = {
      '11111111-1111-4111-8111-111111111111': 'ana',
      '22222222-2222-4222-8222-222222222222': 'ben',
      '33333333-3333-4333-8333-333333333333': 'boss',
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

/** Each user's personal group, created by the first `GET /groups`. */
const groupOf = {} as Record<Who, number>;
async function loadGroups(...users: Who[]) {
  for (const who of users) {
    groupOf[who] = must(myGroupSchema.array().parse((await call('GET', '/groups?mine=true', { as: who })).body)[0]).id;
  }
}

const myGroups = async (as: Who) => myGroupSchema.array().parse((await call('GET', '/groups?mine=true', { as })).body);

describe.skipIf(!TEST_DATABASE_URL)('groups API', () => {
  let factionIds: number[];
  let cody: number, marcus: number, benPlayer: number, zed: number;

  const addPlayer = async (as: Who, groupId: number, name: string) => {
    const res = await call('POST', '/players', { as, body: { groupId, name } });
    expect(res.status).toBe(201);
    return rosterPlayerSchema.parse(res.body).id;
  };

  const game = (groupId: number, winner: number, loser: number): CreateGameDraft => ({
    groupId,
    playedOn: '2026-05-21',
    vpTarget: 10,
    endedEarly: false,
    notes: null,
    seats: [
      { playerId: winner, factionId: must(factionIds[0]), points: 10 },
      { playerId: loser, factionId: must(factionIds[1]), points: 7 },
    ],
    winnerPlayerId: winner,
  });

  const logGame = async (as: Who, groupId: number, winner: number, loser: number) => {
    const res = await call('POST', '/games', { as, body: game(groupId, winner, loser) });
    expect(res.status).toBe(201);
    return gameDetailSchema.parse(res.body);
  };

  beforeAll(async () => {
    await resetDatabase();
    factionIds = (await testPool().query<{ id: number }>('select id from factions order by id limit 2')).rows.map((r) => r.id);
    for (const who of ['ana', 'ben', 'boss'] as const) await call('GET', '/me', { as: who });
  });

  // Whatever the tests above did, every seat's player must be in the same group as its game.
  afterAll(async () => {
    const { rows } = await testPool().query(
      `select gp.game_id, gp.player_id from game_players gp join games g on g.id = gp.game_id join players p on p.id = gp.player_id
       where g.group_id is null or p.group_id is distinct from g.group_id`,
    );
    await closeTestPool();
    expect(rows).toEqual([]);
  });

  it('needs a session, and mine=true', async () => {
    expect((await call('GET', '/groups?mine=true')).status).toBe(401);
    expect((await call('GET', '/groups', { as: 'ana' })).status).toBe(400);
  });

  it('creates one personal group on first use, even for requests at the same time', async () => {
    const results = await Promise.all([myGroups('ana'), myGroups('ana'), myGroups('ana')]);
    const first = must(must(results[0])[0]);
    expect(first).toMatchObject({ name: "Unnamed player's games", role: 'owner' });
    for (const r of results) expect(r).toEqual([first]);
    await loadGroups('ana', 'ben', 'boss');
    expect((await testPool().query('select 1 from groups')).rows).toHaveLength(3);
  });

  it('renames a personal group along with its owner until it has its own name', async () => {
    const setName = (name: string) => testPool().query(UPDATE_DISPLAY_NAME_SQL, [USERS.ana, name]);
    expect((await setName('Anna')).rows[0]).toMatchObject({ display_name: 'Anna' });
    expect((await myGroups('ana')).map((g) => g.name)).toEqual(["Anna's games"]);
    await setName('Ana');
    expect((await myGroups('ana')).map((g) => g.name)).toEqual(["Ana's games"]);
    expect((await myGroups('ben')).map((g) => g.name)).toEqual(["Unnamed player's games"]);

    await testPool().query(`update groups set name = 'Thursday crew' where id = $1`, [groupOf.ana]);
    await setName('Ana B');
    expect((await myGroups('ana')).map((g) => g.name)).toEqual(['Thursday crew']);
  });

  it('keeps people outside a group from adding players, games or imports to it, admins included', async () => {
    cody = await addPlayer('ana', groupOf.ana, 'Cody');
    marcus = await addPlayer('ana', groupOf.ana, 'Marcus');
    benPlayer = await addPlayer('ben', groupOf.ben, 'Ben');
    zed = await addPlayer('ben', groupOf.ben, 'Zed');
    const importBody = {
      groupId: groupOf.ana,
      sourceName: 'x.xlsx',
      games: [
        {
          playedOn: null,
          vpTarget: 10,
          endedEarly: false,
          notes: null,
          seats: [
            { player: { id: cody }, factionId: must(factionIds[0]), points: 10 },
            { player: { name: 'Newcomer' }, factionId: must(factionIds[1]), points: 5 },
          ],
          winner: 0,
        },
      ],
    };
    for (const as of ['ben', 'boss'] as const) {
      expect((await call('POST', '/players', { as, body: { groupId: groupOf.ana, name: 'X' } })).status).toBe(403);
      expect((await call('POST', '/games', { as, body: game(groupOf.ana, cody, marcus) })).status).toBe(403);
      expect((await call('POST', '/imports', { as, body: importBody })).status).toBe(403);
    }
    expect((await call('POST', '/players', { as: 'ana', body: { groupId: 999999, name: 'X' } })).status).toBe(403);
    expect((await call('POST', '/players', { as: 'ana', body: { name: 'X' } })).status).toBe(400);
    expect((await testPool().query('select 1 from games')).rows).toHaveLength(0);
    expect((await testPool().query('select 1 from import_batches')).rows).toHaveLength(0);
  });

  describe('with Ben a member of Ana’s group', () => {
    let anaGame: number, benGame: number;

    beforeAll(async () => {
      await testPool().query('insert into group_members (group_id, user_id) values ($1, $2)', [groupOf.ana, USERS.ben]);
      anaGame = (await logGame('ana', groupOf.ana, cody, marcus)).id;
      const logged = await logGame('ben', groupOf.ana, marcus, cody);
      expect(logged).toMatchObject({ group: { id: groupOf.ana, name: 'Thursday crew' }, createdBy: { id: USERS.ben }, updatedBy: null });
      benGame = logged.id;
      await logGame('ben', groupOf.ben, benPlayer, zed);
    });

    it('lists both groups, his own first', async () => {
      expect((await myGroups('ben')).map((g) => [g.id, g.role])).toEqual([
        [groupOf.ben, 'owner'],
        [groupOf.ana, 'member'],
      ]);
    });

    it("refuses seats from his other group, and doesn't move a game when editing", async () => {
      expect((await call('POST', '/games', { as: 'ben', body: game(groupOf.ana, cody, zed) })).status).toBe(400);
      expect((await call('PUT', `/games/${anaGame}`, { as: 'ben', body: game(groupOf.ben, benPlayer, zed) })).status).toBe(400);
      const res = await call('PUT', `/games/${anaGame}`, { as: 'ben', body: game(groupOf.ben, cody, marcus) });
      expect(gameDetailSchema.parse(res.body).group?.id).toBe(groupOf.ana);
    });

    it("lets him edit any game in the group, recording who edited and keeping who logged it", async () => {
      const res = await call('PUT', `/games/${anaGame}`, { as: 'ben', body: { ...game(groupOf.ana, cody, marcus), notes: 'fixed' } });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ notes: 'fixed', createdBy: { id: USERS.ana }, updatedBy: { id: USERS.ben } });
    });

    it('lets him delete only games he logged; the group owner deletes any', async () => {
      expect((await call('DELETE', `/games/${anaGame}`, { as: 'ben' })).status).toBe(403);
      const extra = await logGame('ben', groupOf.ana, cody, marcus);
      expect((await call('DELETE', `/games/${extra.id}`, { as: 'ben' })).status).toBe(204);
      const another = await logGame('ben', groupOf.ana, cody, marcus);
      expect((await call('DELETE', `/games/${another.id}`, { as: 'ana' })).status).toBe(204);
    });

    it('lets him manage the group’s players, but only the claimant, an owner or an admin removes a claim', async () => {
      expect((await call('PATCH', `/players/${marcus}`, { as: 'ben', body: { name: 'Marc' } })).body).toMatchObject({ name: 'Marc' });
      expect((await call('PATCH', `/players/${benPlayer}`, { as: 'ana', body: { name: 'X' } })).status).toBe(403);
      await call('POST', `/players/${cody}/claim`, { as: 'ana' });
      expect((await call('DELETE', `/players/${cody}/claim`, { as: 'ben' })).status).toBe(403);
    });

    it('refuses to merge players in different groups, even when he is in both', async () => {
      expect((await call('POST', `/players/${zed}/merge`, { as: 'ben', body: { intoPlayerId: cody } })).status).toBe(400);
    });

    it('imports into the group he picks', async () => {
      const seat = (player: object, faction: number, points: number) => ({ player, factionId: must(factionIds[faction]), points });
      const body = {
        groupId: groupOf.ana,
        sourceName: 'shared.xlsx',
        games: [
          { playedOn: null, vpTarget: 10, endedEarly: false, notes: null, seats: [seat({ name: 'CODY' }, 0, 10), seat({ name: 'Jess' }, 1, 4)], winner: 0 },
        ],
      };
      const created = createdImportSchema.parse((await call('POST', '/imports', { as: 'ben', body })).body);
      expect(created.newPlayers).toBe(1);
      const roster = rosterPlayerSchema.array().parse((await call('GET', `/players?groupId=${groupOf.ana}`)).body);
      expect(roster.map((p) => p.name)).toEqual(['Cody', 'Jess', 'Marc']);
      expect((await call('DELETE', `/imports/${created.id}`, { as: 'ben' })).status).toBe(204);
    });

    it('filters by group, by all my groups, and by my claimed player', async () => {
      const games = async (qs: string, as?: Who) => gamesPageSchema.parse((await call('GET', `/games?${qs}`, { as })).body).games.length;
      const overview = async (qs: string, as?: Who) => statsOverviewSchema.parse((await call('GET', `/stats/overview?${qs}`, { as })).body);

      expect(await games(`groupId=${groupOf.ana}`)).toBe(2);
      expect(await games('mine=true', 'ana')).toBe(2);
      expect(await games('mine=true', 'ben')).toBe(3);
      expect(await games('mine=true', 'boss')).toBe(0);
      expect(await overview(`groupId=${groupOf.ana}`)).toMatchObject({ games: 2, players: 2 });
      expect(await overview('mine=true', 'ben')).toMatchObject({ games: 3, players: 4 });

      // Ana claimed Cody above; Ben hasn't claimed anyone.
      expect(await games('me=true', 'ana')).toBe(2);
      expect(await games('me=true', 'ben')).toBe(0);
      expect(await overview('me=true', 'ana')).toMatchObject({ games: 2, players: 1 });
      expect(await overview(`me=true&groupId=${groupOf.ben}`, 'ana')).toMatchObject({ games: 0 });
      for (const path of ['/games', '/stats/overview']) expect((await call('GET', `${path}?me=true`)).status).toBe(401);

      const players = rosterPlayerSchema.array().parse((await call('GET', '/players?mine=true', { as: 'ben' })).body);
      expect(players).toHaveLength(5);
    });

    it('takes his permissions away when he leaves, even over a game he logged', async () => {
      await testPool().query('delete from group_members where group_id = $1 and user_id = $2', [groupOf.ana, USERS.ben]);
      expect((await call('PUT', `/games/${benGame}`, { as: 'ben', body: game(groupOf.ana, cody, marcus) })).status).toBe(403);
      expect((await call('DELETE', `/games/${benGame}`, { as: 'ben' })).status).toBe(403);
      expect((await call('PATCH', `/players/${marcus}`, { as: 'ben', body: { name: 'X' } })).status).toBe(403);
      expect((await call('PUT', `/games/${benGame}`, { as: 'boss', body: game(groupOf.ana, cody, marcus) })).status).toBe(200);
    });
  });
});
