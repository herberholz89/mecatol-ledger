import {
  createdImportSchema,
  gameDetailSchema,
  groupDetailSchema,
  groupInviteSchema,
  INVITE_TOKEN_PATTERN,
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

// Groups: personal groups, and what members, owners, outsiders and admins may do. In the first part
// Ben joins Ana's group by SQL; the second part covers creating groups, invites and membership.
// Real routes and SQL; Neon Auth is faked as in games.test.ts.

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

  it('keeps people outside a group from adding players, games or imports to it', async () => {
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
    expect((await call('POST', '/players', { as: 'ben', body: { groupId: groupOf.ana, name: 'X' } })).status).toBe(403);
    expect((await call('POST', '/games', { as: 'ben', body: game(groupOf.ana, cody, marcus) })).status).toBe(403);
    expect((await call('POST', '/imports', { as: 'ben', body: importBody })).status).toBe(403);
    for (const as of ['ana', 'boss'] as const) {
      const missing = { ...importBody, groupId: 999999 };
      expect((await call('POST', '/players', { as, body: { groupId: 999999, name: 'X' } })).status).toBe(404);
      expect((await call('POST', '/games', { as, body: game(999999, cody, marcus) })).status).toBe(404);
      expect((await call('POST', '/imports', { as, body: missing })).status).toBe(404);
    }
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

  describe('creating groups, invites and membership', () => {
    let club: number;
    let token: string;
    const detail = async (id: number) => groupDetailSchema.parse((await call('GET', `/groups/${id}`)).body);
    const members = async (id: number) => (await detail(id)).members.map((m) => [m.userId, m.role]);

    it('creates a group with you as its owner', async () => {
      expect((await call('POST', '/groups', { body: { name: 'Club' } })).status).toBe(401);
      expect((await call('POST', '/groups', { as: 'ana', body: { name: '  ' } })).status).toBe(400);
      const res = await call('POST', '/groups', { as: 'ana', body: { name: '  Club ' } });
      expect(res.status).toBe(201);
      const created = myGroupSchema.parse(res.body);
      expect(created).toMatchObject({ name: 'Club', role: 'owner' });
      club = created.id;
      expect((await myGroups('ana')).map((g) => g.name)).toEqual(['Thursday crew', 'Club']);
    });

    it("renames only a user's first group along with them", async () => {
      // Ana's display name is "Ana B" here, and her first group has its own name.
      const res = await call('POST', '/groups', { as: 'ana', body: { name: "Ana B's games" } });
      const second = myGroupSchema.parse(res.body).id;
      await testPool().query(UPDATE_DISPLAY_NAME_SQL, [USERS.ana, 'Ana']);
      expect((await detail(second)).name).toBe("Ana B's games");
      await testPool().query('delete from groups where id = $1', [second]); // members go with it (on delete cascade)
    });

    it('shows anyone the group, its counts and members', async () => {
      expect(await detail(groupOf.ana)).toMatchObject({ name: 'Thursday crew', players: 3, members: [{ userId: USERS.ana, displayName: 'Ana', role: 'owner' }] });
      expect((await call('GET', '/groups/999999')).status).toBe(404);
    });

    it('lets owners and admins rename it', async () => {
      expect((await call('PATCH', `/groups/${club}`, { as: 'ben', body: { name: 'Mine now' } })).status).toBe(403);
      expect((await call('PATCH', `/groups/${club}`, { as: 'ana', body: { name: '' } })).status).toBe(400);
      expect((await call('PATCH', `/groups/${club}`, { as: 'ana', body: { name: 'The club' } })).body).toMatchObject({ name: 'The club' });
      expect((await call('PATCH', `/groups/${club}`, { as: 'boss', body: { name: 'Club' } })).body).toMatchObject({ name: 'Club' });
      expect((await call('PATCH', '/groups/999999', { as: 'boss', body: { name: 'Club' } })).status).toBe(404);
    });

    it('lets owners and admins create and list invite links', async () => {
      expect((await call('POST', `/groups/${club}/invites`, { as: 'ben' })).status).toBe(403);
      const res = await call('POST', `/groups/${club}/invites`, { as: 'ana' });
      expect(res.status).toBe(201);
      const invite = groupInviteSchema.parse(res.body);
      expect(invite.token).toMatch(INVITE_TOKEN_PATTERN);
      expect(invite.url).toBe(`http://localhost/join/${invite.token}`);
      expect(invite.createdByName).toBe('Ana');
      const days = (Date.parse(invite.expiresAt) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThan(7.1);
      token = invite.token;

      expect((await call('GET', `/groups/${club}/invites`, { as: 'ben' })).status).toBe(403);
      const listed = groupInviteSchema.array().parse((await call('GET', `/groups/${club}/invites`, { as: 'boss' })).body);
      expect(listed.map((i) => i.token)).toEqual([token]);
    });

    it('shows anyone with the link which group it is for', async () => {
      expect((await call('GET', `/invites/${token}`)).body).toEqual({
        groupId: club,
        groupName: 'Club',
        memberCount: 1,
        expiresAt: expect.any(String) as string,
      });
      expect((await call('GET', '/invites/not-a-token')).status).toBe(404);
      expect((await call('GET', `/invites/${'A'.repeat(22)}`)).status).toBe(404);
    });

    it('joins the group as a member, once', async () => {
      expect((await call('POST', `/invites/${token}/accept`)).status).toBe(401);
      const joined = await call('POST', `/invites/${token}/accept`, { as: 'ben' });
      expect(joined.status).toBe(200);
      expect(joined.body).toEqual({ id: club, name: 'Club', role: 'member' });
      expect((await call('POST', `/invites/${token}/accept`, { as: 'ben' })).body).toEqual({ id: club, name: 'Club', role: 'member' });
      expect((await call('POST', `/invites/${token}/accept`, { as: 'ana' })).body).toEqual({ id: club, name: 'Club', role: 'owner' });
      expect(await members(club)).toEqual([
        [USERS.ana, 'owner'],
        [USERS.ben, 'member'],
      ]);
      expect((await myGroups('ben')).map((g) => g.id)).toContain(club);
      // He can use the group right away.
      expect((await call('POST', '/players', { as: 'ben', body: { groupId: club, name: 'Ben' } })).status).toBe(201);
    });

    it("doesn't let members manage invites, roles or other members", async () => {
      expect((await call('POST', `/groups/${club}/invites`, { as: 'ben' })).status).toBe(403);
      expect((await call('DELETE', `/groups/${club}/invites/${token}`, { as: 'ben' })).status).toBe(403);
      expect((await call('PATCH', `/groups/${club}/members/${USERS.ben}`, { as: 'ben', body: { role: 'owner' } })).status).toBe(403);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.ana}`, { as: 'ben' })).status).toBe(403);
      expect((await call('PATCH', `/groups/${club}/members/${USERS.ben}`, { as: 'ana', body: { role: 'boss' } })).status).toBe(400);
    });

    it('stops a revoked or expired link from working, but keeps who joined', async () => {
      expect((await call('DELETE', `/groups/${club}/invites/${token}`, { as: 'ana' })).status).toBe(204);
      expect((await call('GET', `/invites/${token}`)).status).toBe(410);
      expect((await call('POST', `/invites/${token}/accept`, { as: 'boss' })).status).toBe(410);
      expect((await call('GET', `/groups/${club}/invites`, { as: 'ana' })).body).toEqual([]);
      expect(await members(club)).toHaveLength(2);
      expect((await call('DELETE', `/groups/${club}/invites/${token}`, { as: 'ana' })).status).toBe(204);
      expect((await call('DELETE', `/groups/${groupOf.ana}/invites/${token}`, { as: 'ana' })).status).toBe(404);

      const old = groupInviteSchema.parse((await call('POST', `/groups/${club}/invites`, { as: 'ana' })).body).token;
      await testPool().query(`update group_invites set expires_at = now() - interval '1 minute' where token = $1`, [old]);
      expect((await call('GET', `/invites/${old}`)).status).toBe(410);
      expect((await call('POST', `/invites/${old}/accept`, { as: 'boss' })).status).toBe(410);
    });

    it('lets owners change roles, and always keeps an owner', async () => {
      const setRole = (as: Who, who: Who, role: string) => call('PATCH', `/groups/${club}/members/${USERS[who]}`, { as, body: { role } });
      expect((await setRole('ana', 'ana', 'member')).status).toBe(409);
      expect((await setRole('ana', 'ben', 'owner')).status).toBe(200);
      expect((await setRole('ben', 'ana', 'member')).status).toBe(200);
      expect((await setRole('ben', 'ben', 'member')).status).toBe(409);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.ben}`, { as: 'ben' })).status).toBe(409);
      expect((await setRole('ben', 'boss', 'owner')).status).toBe(404);
      expect((await setRole('boss', 'ana', 'owner')).status).toBe(200);
      expect(await members(club)).toEqual([
        [USERS.ana, 'owner'],
        [USERS.ben, 'owner'],
      ]);
    });

    it('keeps one owner when two owners leave at once', async () => {
      const results = await Promise.all([
        call('DELETE', `/groups/${club}/members/${USERS.ana}`, { as: 'ana' }),
        call('DELETE', `/groups/${club}/members/${USERS.ben}`, { as: 'ben' }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
      const left = await members(club);
      expect(left).toHaveLength(1);
      expect(left[0]?.[1]).toBe('owner');
      // Put Ana back as the owner for the next tests.
      await testPool().query(`delete from group_members where group_id = $1`, [club]);
      await testPool().query(`insert into group_members (group_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'member')`, [club, USERS.ana, USERS.ben]);
    });

    it('lets owners remove members, and members leave; their games stay', async () => {
      const benClubPlayer = must((await testPool().query<{ id: number }>(`select id from players where group_id = $1 and name = 'Ben'`, [club])).rows[0]).id;
      const anaClubPlayer = await addPlayer('ana', club, 'Ana');
      const logged = await logGame('ben', club, benClubPlayer, anaClubPlayer);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.boss}`, { as: 'ana' })).status).toBe(404);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.ben}`, { as: 'boss' })).status).toBe(204);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.ben}`, { as: 'ben' })).status).toBe(404);
      expect((await call('POST', '/players', { as: 'ben', body: { groupId: club, name: 'Again' } })).status).toBe(403);
      expect((await call('GET', `/games/${logged.id}`)).body).toMatchObject({ group: { id: club } });

      await testPool().query(`insert into group_members (group_id, user_id) values ($1, $2)`, [club, USERS.ben]);
      expect((await call('DELETE', `/groups/${club}/members/${USERS.ben}`, { as: 'ben' })).status).toBe(204);
      expect((await myGroups('ben')).map((g) => g.id)).not.toContain(club);
    });

    it('lets admins add players, games and imports to any group', async () => {
      const bossPlayer = await addPlayer('boss', club, 'Guest');
      const anaClubPlayer = must((await testPool().query<{ id: number }>(`select id from players where group_id = $1 and name = 'Ana'`, [club])).rows[0]).id;
      expect((await logGame('boss', club, bossPlayer, anaClubPlayer)).group).toMatchObject({ id: club });
      const seat = (player: object, faction: number, points: number) => ({ player, factionId: must(factionIds[faction]), points });
      const body = {
        groupId: club,
        sourceName: 'admin.xlsx',
        games: [{ playedOn: null, vpTarget: 10, endedEarly: false, notes: null, seats: [seat({ id: bossPlayer }, 0, 10), seat({ name: 'Visitor' }, 1, 4)], winner: 0 }],
      };
      const res = await call('POST', '/imports', { as: 'boss', body });
      expect(res.status).toBe(201);
      expect(createdImportSchema.parse(res.body).newPlayers).toBe(1);
    });

    it('lets owners and admins delete a group with no games, with its players, members and links', async () => {
      const oops = myGroupSchema.parse((await call('POST', '/groups', { as: 'ana', body: { name: 'Oops' } })).body).id;
      await addPlayer('ana', oops, 'Temp');
      const link = groupInviteSchema.parse((await call('POST', `/groups/${oops}/invites`, { as: 'ana' })).body).token;
      expect((await call('POST', `/invites/${link}/accept`, { as: 'ben' })).status).toBe(200);

      expect((await call('DELETE', `/groups/${oops}`)).status).toBe(401);
      expect((await call('DELETE', `/groups/${oops}`, { as: 'ben' })).status).toBe(403);
      expect((await call('DELETE', '/groups/999999', { as: 'boss' })).status).toBe(404);
      expect((await call('DELETE', `/groups/${oops}`, { as: 'ana' })).status).toBe(204);

      expect((await call('GET', `/groups/${oops}`)).status).toBe(404);
      expect((await call('GET', `/invites/${link}`)).status).toBe(404);
      const left = await testPool().query(
        `select (select count(*) from players where group_id = $1)::int as players,
                (select count(*) from group_members where group_id = $1)::int as members,
                (select count(*) from group_invites where group_id = $1)::int as invites`,
        [oops],
      );
      expect(left.rows[0]).toEqual({ players: 0, members: 0, invites: 0 });
      expect((await myGroups('ben')).map((g) => g.id)).not.toContain(oops);

      // Admins delete any empty group, even one they aren't in.
      const other = myGroupSchema.parse((await call('POST', '/groups', { as: 'ana', body: { name: 'Typo' } })).body).id;
      expect((await call('DELETE', `/groups/${other}`, { as: 'boss' })).status).toBe(204);
    });

    it("refuses to delete a group with games, or the user's only group", async () => {
      expect((await call('DELETE', `/groups/${club}`, { as: 'ana' })).status).toBe(409);
      expect((await call('DELETE', `/groups/${club}`, { as: 'boss' })).status).toBe(409);
      expect((await detail(club)).games).toBeGreaterThan(0);

      const [personal] = await myGroups('cleo');
      const only = must(personal).id;
      expect((await call('DELETE', `/groups/${only}`, { as: 'cleo' })).status).toBe(409);
      const second = myGroupSchema.parse((await call('POST', '/groups', { as: 'cleo', body: { name: 'Second' } })).body).id;
      expect((await call('DELETE', `/groups/${only}`, { as: 'cleo' })).status).toBe(204);
      expect((await call('DELETE', `/groups/${second}`, { as: 'cleo' })).status).toBe(409);
      expect((await myGroups('cleo')).map((g) => g.id)).toEqual([second]);
    });
  });
});
