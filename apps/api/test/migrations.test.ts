import { FACTION_ALIAS_SEED, FACTION_SEED } from '@mecatol/shared';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { must } from './test-db.js';
import { toAppUser, UPDATE_DISPLAY_NAME_SQL, UPSERT_APP_USER_SQL } from '../src/db/users.js';

// Runs against a real Postgres: the CI service container, or a local database.
// Skipped when TEST_DATABASE_URL isn't set. The database is wiped first.
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('migrations', () => {
  const pool = new pg.Pool({ connectionString: url });

  beforeAll(async () => {
    await pool.query('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;');
    await migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' });
  });

  afterAll(() => pool.end());

  it('seeds the 30 factions from the shared list', async () => {
    const { rows } = await pool.query<{ name: string; expansion: string }>(
      'select name, expansion from factions order by name',
    );
    const expected = [...FACTION_SEED].sort((a, b) => a.name.localeCompare(b.name));
    expect(rows.sort((a, b) => a.name.localeCompare(b.name))).toEqual(expected);
  });

  it('seeds the aliases from the shared list', async () => {
    const { rows } = await pool.query<{ alias: string; name: string }>(
      'select a.alias, f.name from faction_aliases a join factions f on f.id = a.faction_id',
    );
    expect(Object.fromEntries(rows.map((r) => [r.alias, r.name]))).toEqual(FACTION_ALIAS_SEED);
  });

  it('rejects unknown expansions', async () => {
    await expect(pool.query("insert into factions (name, expansion) values ('X', 'nope')")).rejects.toThrow(
      /factions_expansion_check/,
    );
  });

  it('creates app_users with a role check', async () => {
    const id = '57196779-a30c-4b00-816e-fd683d01c6d4';
    const { rows } = await pool.query<{ role: string; display_name: string | null }>(
      "insert into app_users (id, email) values ($1, 'me@example.com') returning role, display_name",
      [id],
    );
    expect(rows[0]).toEqual({ role: 'user', display_name: null });
    await expect(pool.query("update app_users set role = 'owner' where id = $1", [id])).rejects.toThrow(
      /app_users_role_check/,
    );
    await pool.query('delete from app_users');
  });

  it('upserts app_users: refreshes email, promotes admins, never demotes', async () => {
    const id = '57196779-a30c-4b00-816e-fd683d01c6d4';
    const upsert = async (email: string, isAdmin: boolean) =>
      toAppUser((await pool.query(UPSERT_APP_USER_SQL, [id, email, isAdmin])).rows[0]);

    expect(await upsert('me@example.com', false)).toMatchObject({ id, email: 'me@example.com', role: 'user', displayName: null });
    expect(await upsert('new@example.com', false)).toMatchObject({ email: 'new@example.com', role: 'user' });
    expect(await upsert('new@example.com', true)).toMatchObject({ role: 'admin' });
    expect(await upsert('new@example.com', false)).toMatchObject({ role: 'admin' });

    const renamed = toAppUser((await pool.query(UPDATE_DISPLAY_NAME_SQL, [id, 'Cody'])).rows[0]);
    expect(renamed).toMatchObject({ displayName: 'Cody', role: 'admin' });
    expect(renamed.createdAt).toBeInstanceOf(Date);
    await pool.query('delete from app_users');
  });

  describe('games tables', () => {
    const owner = '57196779-a30c-4b00-816e-fd683d01c6d4';
    let p1: number, p2: number, f1: number, f2: number, group: number;

    beforeAll(async () => {
      await pool.query("insert into app_users (id, email) values ($1, 'owner@example.com')", [owner]);
      group = must((await pool.query<{ id: number }>("insert into groups (name, created_by) values ('G', $1) returning id", [owner])).rows[0]).id;
      const ins = async (name: string) =>
        must((await pool.query<{ id: number }>('insert into players (name, created_by, group_id) values ($1, $2, $3) returning id', [name, owner, group])).rows[0])
          .id;
      p1 = await ins('Cody');
      p2 = await ins('Marcus');
      const { rows } = await pool.query<{ id: number }>('select id from factions order by id limit 2');
      [f1, f2] = rows.map((r) => r.id) as [number, number];
    });

    const newGame = async (endedEarly = false) =>
      must((await pool.query<{ id: number }>('insert into games (created_by, ended_early, group_id) values ($1, $2, $3) returning id', [owner, endedEarly, group])).rows[0]).id;
    const seat = (g: number, p: number, f: number, points: number, win: boolean) =>
      pool.query('insert into game_players (game_id, player_id, faction_id, points, is_winner) values ($1, $2, $3, $4, $5)', [g, p, f, points, win]);

    it('keeps player names unique per group ignoring case, and trimmed', async () => {
      const ins = (name: string) => pool.query('insert into players (name, created_by, group_id) values ($1, $2, $3)', [name, owner, group]);
      await expect(ins('cody')).rejects.toThrow(/players_roster_name_unique/);
      await expect(ins(' Eve')).rejects.toThrow(/players_name_check/);
      await expect(ins('')).rejects.toThrow(/players_name_check/);
    });

    it('allows at most one winner and one seat per faction', async () => {
      const g = await newGame();
      await seat(g, p1, f1, 10, true);
      await expect(seat(g, p2, f2, 9, true)).rejects.toThrow(/one_winner_per_game/);
      await expect(seat(g, p2, f1, 9, false)).rejects.toThrow(/game_players_game_faction_unique/);
      await expect(seat(g, p2, f2, -1, false)).rejects.toThrow(/game_players_points_check/);
    });

    it('derives player count, winner and spread in game_summary', async () => {
      const g = await newGame();
      await seat(g, p1, f1, 11, true);
      await seat(g, p2, f2, 6, false);
      const tie = await newGame(true);
      await seat(tie, p1, f1, 8, false);
      await seat(tie, p2, f2, 8, true);
      const { rows } = await pool.query(
        'select game_id, player_count, point_spread, winner_player_id, winner_faction_id, winner_points from game_summary where game_id = any($1) order by game_id',
        [[g, tie]],
      );
      expect(rows).toEqual([
        { game_id: g, player_count: 2, point_spread: 5, winner_player_id: p1, winner_faction_id: f1, winner_points: 11 },
        { game_id: tie, player_count: 2, point_spread: 0, winner_player_id: p2, winner_faction_id: f2, winner_points: 8 },
      ]);
    });

    it('deletes seats with their game', async () => {
      const g = await newGame();
      await seat(g, p1, f1, 10, true);
      await pool.query('delete from games where id = $1', [g]);
      expect((await pool.query('select 1 from game_players where game_id = $1', [g])).rows).toHaveLength(0);
    });
  });

  it('is safe to re-run', async () => {
    await migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' });
    const { rows } = await pool.query<{ n: string }>('select count(*) as n from factions');
    expect(rows[0]?.n).toBe('30');
  });
});

/** Migrates a wiped database through the migrations with idx below `upTo` (all of them when omitted). */
async function migrateFresh(pool: pg.Pool, upTo?: number): Promise<void> {
  await pool.query('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;');
  await migrateTo(pool, upTo);
}

async function migrateTo(pool: pg.Pool, upTo?: number): Promise<void> {
  if (upTo === undefined) return migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' });
  const folder = mkdtempSync(join(tmpdir(), 'mecatol-migrations-'));
  try {
    cpSync('./drizzle', folder, { recursive: true });
    const journalPath = join(folder, 'meta/_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((e) => e.idx < upTo);
    writeFileSync(journalPath, JSON.stringify(journal));
    await migrate(drizzle({ client: pool }), { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

describe.skipIf(!url)('0006_groups backfill', () => {
  const pool = new pg.Pool({ connectionString: url });
  const ana = '11111111-1111-4111-8111-111111111111';
  const ben = '22222222-2222-4222-8222-222222222222';
  const idle = '33333333-3333-4333-8333-333333333333';

  beforeAll(async () => {
    await migrateFresh(pool, 6);
    await pool.query(
      `insert into app_users (id, email, display_name) values ($1, 'ana@example.com', 'Ana'), ($2, 'ben@example.com', null), ($3, 'idle@example.com', 'Idle')`,
      [ana, ben, idle],
    );
    await pool.query(`insert into players (name, created_by) values ('Eric', $1), ('Jess', $1), ('Eric', $2), ('Zed', $2)`, [ana, ben]);
    for (const owner of [ana, ben]) {
      await pool.query(
        `with g as (insert into games (created_by) values ($1) returning id)
         insert into game_players (game_id, player_id, faction_id, points, is_winner)
         select g.id, p.id, p.n, 10 - p.n, p.n = 1
         from g, (select id, row_number() over (order by id)::int as n from players where created_by = $1) p`,
        [owner],
      );
    }
    await migrateTo(pool, 7);
  });

  afterAll(() => pool.end());

  it('gives every user a personal group they own', async () => {
    const { rows } = await pool.query(
      `select g.name, g.created_by, m.user_id, m.role from groups g join group_members m on m.group_id = g.id order by g.created_by`,
    );
    expect(rows).toEqual([
      { name: "Ana's games", created_by: ana, user_id: ana, role: 'owner' },
      { name: "Unnamed player's games", created_by: ben, user_id: ben, role: 'owner' },
      { name: "Idle's games", created_by: idle, user_id: idle, role: 'owner' },
    ]);
  });

  it("puts players and games in their creator's group, and seat_results shows it", async () => {
    for (const table of ['players', 'games', 'seat_results']) {
      const { rows } = await pool.query<{ ok: boolean; n: number }>(
        `select bool_and(t.group_id is not null and g.created_by = t.created_by) as ok, count(*)::int as n
         from ${table} t left join groups g on g.id = t.group_id`,
      );
      expect(rows[0]).toEqual({ ok: true, n: table === 'games' ? 2 : 4 });
    }
  });

  it('still accepts writes from the code before it, which set no group', async () => {
    await pool.query(`insert into players (name, created_by) values ('Late', $1) on conflict (created_by, lower(name)) do nothing`, [ana]);
    await pool.query('insert into games (created_by) values ($1)', [ana]);
  });
});

describe.skipIf(!url)('0007_groups_required', () => {
  const pool = new pg.Pool({ connectionString: url });
  const ana = '11111111-1111-4111-8111-111111111111';
  const late = '22222222-2222-4222-8222-222222222222';
  let anaGroup: number;
  let otherGroup: number;

  beforeAll(async () => {
    await migrateFresh(pool, 7);
    // Ana has a personal group (0006). Late signed up after 0006 and used the Worker from before
    // V2.1, so they have no group and neither do their rows. Ana also wrote one row the old way.
    await pool.query(`insert into app_users (id, email, display_name) values ($1, 'ana@example.com', 'Ana')`, [ana]);
    await pool.query(`insert into groups (name, created_by) values ('Ana''s games', $1), ('Club', $1)`, [ana]);
    [anaGroup, otherGroup] = (await pool.query<{ id: number }>('select id from groups order by id')).rows.map((r) => r.id) as [number, number];
    await pool.query(`insert into group_members (group_id, user_id, role) values ($1, $3, 'owner'), ($2, $3, 'owner')`, [anaGroup, otherGroup, ana]);
    await pool.query(`insert into players (name, created_by, group_id) values ('Eric', $1, $2)`, [ana, anaGroup]);
    await pool.query(`insert into players (name, created_by) values ('Jess', $1)`, [ana]);
    await pool.query(`insert into app_users (id, email, display_name) values ($1, 'late@example.com', null)`, [late]);
    await pool.query(`insert into players (name, created_by) values ('Eric', $1)`, [late]);
    await pool.query('insert into games (created_by) values ($1), ($2)', [ana, late]);
    await migrateTo(pool);
  });

  afterAll(() => pool.end());

  it("backfills rows without a group into their creator's personal group", async () => {
    const { rows } = await pool.query<{ name: string; owner: string; group_name: string }>(
      `select p.name, p.created_by as owner, g.name as group_name from players p join groups g on g.id = p.group_id order by p.id`,
    );
    expect(rows).toEqual([
      { name: 'Eric', owner: ana, group_name: "Ana's games" },
      { name: 'Jess', owner: ana, group_name: "Ana's games" },
      { name: 'Eric', owner: late, group_name: "Unnamed player's games" },
    ]);
    const games = await pool.query<{ group_id: number }>('select group_id from games order by id');
    expect(games.rows[0]?.group_id).toBe(anaGroup);
    const lateGroup = await pool.query(`select m.role from group_members m join groups g on g.id = m.group_id where m.user_id = $1`, [late]);
    expect(lateGroup.rows).toEqual([{ role: 'owner' }]);
  });

  it('requires a group on players and games', async () => {
    await expect(pool.query(`insert into players (name, created_by) values ('Nope', $1)`, [ana])).rejects.toThrow(/null value/);
    await expect(pool.query('insert into games (created_by) values ($1)', [ana])).rejects.toThrow(/null value/);
  });

  it('keeps names unique per group, so one person can add the same name to two groups', async () => {
    await pool.query(`insert into players (name, created_by, group_id) values ('Eric', $1, $2)`, [ana, otherGroup]);
    await expect(pool.query(`insert into players (name, created_by, group_id) values ('ERIC', $1, $2)`, [late, anaGroup])).rejects.toThrow(
      /players_roster_name_unique/,
    );
    // V2.1 code inserts with `on conflict do nothing`, naming no columns.
    const skipped = await pool.query(`insert into players (name, created_by, group_id) values ('eric', $1, $2) on conflict do nothing`, [ana, anaGroup]);
    expect(skipped.rowCount).toBe(0);
  });

  it('allows one claim per account per group', async () => {
    await pool.query(`update players set user_id = $1 where name = 'Eric' and group_id in ($2, $3)`, [ana, anaGroup, otherGroup]);
    await expect(pool.query(`update players set user_id = $1 where name = 'Jess'`, [ana])).rejects.toThrow(/one_player_per_user/);
  });
});
