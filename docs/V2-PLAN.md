# Mecatol Ledger — V2 Plan

Status: **Decisions confirmed 2026-12-04** (see the decision log at the bottom). V2.1, V2.2, V2.2.1 and V2.3 are built (see their milestone notes); the rest isn't. Next: V2.4.

## Goal
Friends who play together share one roster, so a game logged by any of them counts for everyone and nobody shows up twice. On top of that: head-to-head records and Elo ratings.

### The scenario V2 must solve
User A imported the spreadsheet, so A's roster has players **A, B, C**. User B then logged a new game from B's own account, so B's roster has **A, B, C** again, with A's name misspelled. Every person now exists twice, and their stats are split. A should be able to fix the misspelling of A's own name.

After V2:
1. A turns their roster into a playgroup and sends B an invite link.
2. B joins and uses **Move players into group**, mapping each of B's players onto the matching group player (the misspelled one onto A's player). B's seats move onto those players, B's duplicates are deleted, and B's game moves into the group.
3. If B had kept the misspelled player separate, A could claim it and rename it, or merge it into A's own player. A claimed player's name can be changed only by the person who claimed it (or an admin).

---

## 1. Core idea: every roster is a group

Today a roster is "the players a user created". In V2, **a roster is a group**, and players and games belong to a group instead of to a user.

- Each user gets a **personal group** (created by the migration for existing users, and lazily on first use for new ones). With one member it behaves exactly like v1.
- Sharing means inviting people into a group. There's no separate "shared roster" concept to keep in sync.
- A user can be in several groups (say, a home group and a convention group). Each group has its own players.
- `created_by` stays on players and games as "added by / logged by" for display and audit. It no longer decides permissions.

Alternatives considered:
- **A cross-roster "person" link** (player X in one roster = player X in another). Rejected: every stats query would have to resolve identities, and duplicates would never actually go away.
- **Copying games between rosters.** Rejected: two copies drift apart, and global faction stats would double-count.

## 2. Permissions (v2)

| Action | Anonymous | Group member | Group owner | Admin |
|---|---|---|---|---|
| View games, stats, players, group pages | ✅ | ✅ | ✅ | ✅ |
| Log a game in the group | | ✅ | ✅ | ✅ |
| Edit a group game | | ✅ ¹ | ✅ | ✅ |
| Delete a group game | | Own games | ✅ | ✅ |
| Add / archive / merge group players | | ✅ | ✅ | ✅ |
| Rename an **unclaimed** player | | ✅ | ✅ | ✅ |
| Rename a **claimed** player | | Only the claimant | Only the claimant | ✅ |
| Claim a player ("This is me") | | ✅ (one per group) | ✅ | ✅ |
| Invite links, remove members, rename group | | | ✅ | ✅ |
| Delete a group with no games | | | ✅ | ✅ |
| Move players into another group | | Must be a member of the target group **and** owner of the source group | | ✅ |
| Add a user to a group directly (no invite) | | | | ✅ |
| Merge a whole group into another group | | | | ✅ |

¹ This covers the v2 candidate "game participants (non-owners) editing". Games get `updated_by` so the game page can show who last edited it.

## 3. Schema changes ⚠️

**New tables:** `groups`, `group_members`, `group_invites`.
**Changed:** `players` (+`group_id`, roster uniqueness and claim uniqueness move to the group), `games` (+`group_id`, +`updated_by`), view `seat_results` (+`group_id` at the end).

```sql
create table groups (
  id          serial primary key,
  name        text not null check (name = btrim(name) and char_length(name) between 1 and 60),
  created_by  uuid not null references app_users(id),
  created_at  timestamptz not null default now()
);

create table group_members (
  group_id   int  not null references groups(id) on delete cascade,
  user_id    uuid not null references app_users(id),
  role       text not null default 'member' check (role in ('owner', 'member')),
  joined_at  timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index group_members_user_idx on group_members (user_id);

-- Shareable link /join/:token. No email is sent; owners copy the link into the group chat.
create table group_invites (
  token       text primary key,              -- 128 random bits, base64url (crypto.getRandomValues, ~0 CPU)
  group_id    int  not null references groups(id) on delete cascade,
  created_by  uuid not null references app_users(id),
  expires_at  timestamptz not null,          -- default 7 days
  revoked     boolean not null default false,
  created_at  timestamptz not null default now()
);

alter table players add column group_id int references groups(id);
alter table games   add column group_id int references groups(id);
alter table games   add column updated_by uuid references app_users(id);
create index players_group_idx on players (group_id);
create index games_group_idx   on games (group_id);

-- Roster uniqueness and claims move from "per user" to "per group":
--   players_roster_name_unique (created_by, lower(name))  →  (group_id, lower(name))
--   one_player_per_user (user_id)                         →  (group_id, user_id) where user_id is not null
-- One claim per group instead of one in total, so a user can claim their player in each group
-- they play in. "My stats" adds up all of a user's claimed players.

-- seat_results: CREATE OR REPLACE adding g.group_id as the last column.
```

**Invariant (enforced in the app, with guards inside each write):** every seat's player is in the same group as its game. A test query in CI checks that no row breaks it. (Composite foreign keys on `game_players` could enforce it in the database, but moving players between groups would then need deferred constraints. Not worth it.)

### Migration, in two steps (backward compatible)
1. **0006_groups** (ships with V2.1): create the tables, add the nullable columns, and backfill:
   - one group per existing user, named "‹display name›'s games", with that user as `owner`;
   - `players.group_id` / `games.group_id` = the personal group of `created_by`.

   App code from here on always writes `group_id`. Old code still works because the columns are nullable.
2. **0007_groups_required** (ships with V2.2, once V2.1 is deployed and has written `group_id` everywhere): `set not null` on both columns, then swap the two unique indexes. The old `(created_by, name)` index has to be gone before players can move between groups.
   - **Backfill again first**, with the same statements as 0006: rows written by the old Worker between the 0006 migration and the V2.1 deploy (or after a rollback) have no group. Until then the API returns `groupId: null` for them and only admins can edit them.
   - **Keep the index names** `players_roster_name_unique` and `one_player_per_user` on the new indexes. V2.1 code checks for them by name, and its `insert … on conflict do nothing` names no columns, so it keeps working on either side of 0007.

## 4. Features and flows

### Group switcher
The header gets a group picker (it's hidden while you only have your personal group). The players list, the game form's player picker, the import target and the "mine" filters are scoped to the selected group.

`mine=true` changes meaning, from "games I logged" to **"games in my groups"**. That's the point: a game logged by any member shows up for everyone in the group. New filters: `groupId=` (one group) and `me=true` (seats played by any of my claimed players).

### Invites & membership
- An owner renames the group, creates or revokes invite links, and removes members. Owners can promote a member to owner, and a group always keeps at least one owner.
- `/join/:token`: sign in if needed, see the group's name and members, then press Join.
- Leaving a group keeps the games you logged there. They belong to the group, not to you.

### Deleting a group
Groups can be created by mistake (any user can create one from the account page), so owners can delete them. Games are shared and deleting them can't be undone, so only a group with **no games** can be deleted:
- Owners and admins delete a group from its page, after a confirmation. Its players (none of whom have played a game), members and invite links go with it, and so do claims on those players.
- A group with games is refused with 409 ("Move or delete its games first"). An owner empties it by deleting the games or, from V2.3, by moving its players into another group. Admins use the V2.3 group merge, which deletes the emptied source group.
- You can't delete your only group (409). Otherwise `GET /api/groups?mine=true` would quietly create a new personal group on your next visit.
- If you delete your personal group and keep others, the next-oldest group you created is treated as personal for display-name renames. It's renamed only while it still has the default "‹name›'s games", so this is left as is.

### Move players into a group (cross-roster merge)
Page: `/groups/:id/move-in`. It reuses the import page's name-mapping UI.
1. Pick a source group you own (usually your personal group) and choose which of its players to bring in.
2. Map each one to an existing player in the target group, or **Add as new**.
3. Games move along when **all** of their seats are being moved. A game with only some of its players selected is listed as blocking: select its other players or leave it behind.
4. Preview: N players merged, M added, K games moved, plus any blocking games.
5. Commit as one `db.batch`: move seats onto mapped players, move added players, move games, delete the merged-away players. Every statement repeats its guards, the same pattern as `mergePlayers` today. The same rules apply as in a merge: two players who sat in the same game can't be mapped onto each other, and two different claims can't collide.

**Possible-duplicate games:** after a move (and on the group page) the app flags pairs of games in the group with the same date (or both undated) and the same seats (player, faction, points). That catches two members logging the same game. Each flagged pair gets a "Delete this copy" action, limited to people allowed to delete that game.

### Admin: add members and merge groups (no invite)
For when an admin wants to fix duplicate rosters without waiting for anyone to accept an invite. No new tables.
- **Add member:** on a group's admin page, an admin picks an existing user and adds them as `member`. Adding someone already in the group does nothing. The added user isn't asked; they can leave at any time.
- **Merge group into group** (`/admin/groups/merge`):
  1. Pick a source group and a target group.
  2. Map each source player to a target player or **Add as new**, using the same mapping UI and preview as move-in.
  3. On commit, one `db.batch` moves all of the source's seats, players and games, adds the source's members to the target (an owner of the source stays an owner in the target only if the admin ticks "keep owners"; otherwise they become members), and deletes the now-empty source group and its invite links.
  4. Same rules as move-in and player merge: two players who sat in the same game can't be mapped onto each other, and two different claims can't collide. The duplicate-game check runs afterwards.
- Unlike move-in, a merge always moves **every** player and game, so there are no blocking games.

### Claims & claimant rename
- Claim requires membership in the player's group. That keeps strangers from claiming and renaming your friends.
- Once a player is claimed, only the claimant (or an admin) can rename them. Unclaiming unlocks the name again.
- `/account` lists your claimed players per group. **My stats** (`me=true`) adds them up.

### Import
The import page gets a target-group picker (defaults to the selected group). Import batches stay owned by the importer for undo.

### Head-to-head
`/players/:id` gets an opponents table: games together, and how often each finished ahead of the other (more points; the winner counts as ahead on a tie). In 2-player games that's simply wins vs losses. Filters: group and player count. One self-join on `seat_results`, no new tables.

### Elo ratings
- Per group (ratings across groups that never play each other mean little), plus an optional global rating.
- Multiplayer games are scored as pairwise Elo: each pair of seats is a match, by finishing position, with K scaled by 1/(n−1).
- Order: `played_on` with undated games first, then `id`. Most of the imported history is undated, so its order is only approximate. The page says so.
- **Computed in the browser** from the group's seat results, the same way spreadsheet parsing is. It's sequential and replays the whole history, so it stays out of the Worker's 10 ms CPU budget. Nothing is stored. A later option is a cached table rebuilt on game writes, if groups get large.

## 5. API changes

```
GET    /api/groups?mine=true                 POST /api/groups (user)
GET    /api/groups/:id                       PATCH /api/groups/:id (owner/admin)
DELETE /api/groups/:id/members/:userId       (owner/admin, or yourself to leave)
PATCH  /api/groups/:id/members/:userId       (owner/admin)  body: { role }
DELETE /api/groups/:id                       (owner/admin)  only when the group has no games
POST   /api/groups/:id/invites               (owner/admin)  → { token, url, expiresAt }
DELETE /api/groups/:id/invites/:token        (owner/admin)
GET    /api/invites/:token                   (public preview: group name, member count)
POST   /api/invites/:token/accept            (user)
POST   /api/groups/:id/move-in/preview       (user)  body: { sourceGroupId, mappings[] }
POST   /api/groups/:id/move-in               (user)  same body; re-validated server-side
GET    /api/groups/:id/duplicate-games       (member)
GET    /api/admin/groups                     (admin)  every group, with counts and owners
POST   /api/admin/groups/:id/members         (admin)  body: { userId }
POST   /api/admin/groups/:id/merge-in/preview (admin) body: { sourceGroupId, mappings[], keepOwners }
POST   /api/admin/groups/:id/merge-in        (admin)  same body; re-validated server-side

POST   /api/games, POST /api/players, POST /api/imports   now take groupId
GET    /api/games, /api/stats/*              add groupId=, me=; mine= now means "my groups"
GET    /api/stats/head-to-head?playerId=&groupId=&playerCount=
GET    /api/stats/seats?groupId=             (compact seat list for Elo in the browser)
```

## 6. Milestones (each shippable)

1. **V2.1 Groups foundation** ✅. Migration 0006 with backfill. Permissions switch to group membership. Group switcher and `groupId` / `me` filters; `mine` means my groups. Nothing changes for the user yet, since everyone is alone in their personal group.
   - API: `GET /api/groups?mine=true` (creates your personal group on first call, so new users get one on first sign-in). `POST /api/games`, `POST /api/players`, `POST /api/imports` and `POST /api/imports/:id/games` require `groupId`, and you must be in the group. Game details carry `group` and `updatedBy`; players carry `groupId` / `groupName` instead of `ownerName`.
   - A personal group is named "‹display name›'s games" ("Unnamed player's games" before one is set) and is renamed along with its owner until someone gives it another name.
   - **Admins edit, delete and manage players in any group, but add players, games and imports only to groups they're in**, until 0007: before it, the `(created_by, name)` index would let an admin's own player names block players they add to someone else's group. The permission table above applies in full from V2.2.
   - Removing a claim: the claimant, a group owner, or an admin (before: the roster owner).
   - Web: `mine=true` in a page's URL means the selected group (sent as `groupId` when you're in several), so the "Only …'s games" checkbox and shared links follow the header switcher. Account page lists the selected group's players. No `me` toggle in the web app yet; "My stats" comes with V2.4.
2. **V2.2 Invites & membership** ✅. Migration 0007. Create or rename groups, invite links, join, leave, remove members, owner role.
   - 0007 backfills rows without a group, makes `group_id` required on players and games, and moves both unique indexes to the group under their old names. **Claims become one per group** in the database from here.
   - So that per-group claims don't let strangers claim in every group, **claiming now requires membership** of the player's group (or admin), pulled forward from V2.4. Claimant-only rename and "My stats" stay in V2.4. The account page lists all of your claimed players.
   - Admins add players, games and imports to any group (the V2.1 restriction is gone).
   - API as in section 5, plus `GET /api/groups/:id/invites` (owners/admins) to list open links. `GET /api/groups/:id` is public and carries counts and members. `GET /api/invites/:token` answers 404 for unknown tokens and 410 for expired or revoked ones.
   - A group keeps at least one owner: demoting or removing the last owner (including leaving) is refused with 409. Membership changes lock the group row first, so two owners leaving at once can't both succeed.
   - Leaving or being removed keeps your games and players in the group, and keeps any claim you have there.
   - Only a user's first group (their personal one) is renamed along with their display name; groups they create later keep their names.
   - Web: `/groups/:id` (rename, members and roles, invite links with copy and revoke), `/join/:token` (preview, sign in, join), and "My groups" with a new-group form on the account page. The game page links its group.
   - Not built: deleting a group (added in V2.2.1).
3. **V2.2.1 Delete a group** ✅. No schema change. `DELETE /api/groups/:id` for owners and admins, only when the group has no games (see "Deleting a group" in section 4).
   - The existing foreign keys back the rule: `group_members` and `group_invites` cascade, and `games.group_id` doesn't, so the database refuses to delete a group that still has games even if a game is logged at the same moment. A group without games has no seats, so its players can be deleted.
   - Lock the group row first, like the membership changes. Then one statement deletes the group's players and the group, guarded by "caller is an owner (or admin)" and "no games". 404 for a missing group, 403 for non-owners, 409 for a group with games or your only group.
   - Web: a "Delete group" section on `/groups/:id` for owners and admins, with a confirmation. It's disabled with an explanation while the group has games. After a delete, the header switcher falls back to another group and group queries are refetched.
   - Tests: owner deletes an empty group (members, invites and players go too); a member gets 403; a group with games and your last group get 409; an admin can delete any empty group.
4. **V2.3 Move players into a group** ✅. No schema change. First write that moves players between groups, so game, import and merge writes must then lock the players they use (`for share`) or repeat "player is in the game's group" in every statement. V2.1 checks it before writing, which is enough while players never move. Mapping wizard, game moves, duplicate-game finder, plus the admin tools (add member directly, merge group into group), which reuse the same mapping UI and write logic. **This finishes the scenario**, either by invite + move-in or by an admin merge.
   - Body of move-in and merge-in: `{ sourceGroupId, mappings: [{ playerId, intoPlayerId | null }] }` (+ `keepOwners` for a merge). Players left out of a move-in stay behind; a merge must list every source player. Both answer with the preview (`merged`, `added`, `games`, `members`, `blocking`, `problems`); a commit that's stopped answers 409 with the preview.
   - Problems: a player no longer in its group, "add as new" with a name the target already has (no renaming on the way in: map onto that player, or rename one first), two different claims colliding (including an account that already claimed someone in the target), and two players who sat in the same game mapped onto one.
   - **Locking.** `createGame` and imports lock their existing players `for share` in the same statement and write only if all are still in the group (Postgres re-checks a locked row against its newest version). `updateGame` and the player merge lock their players first in the batch and repeat the group check in every statement. A move locks the players involved, then the source games they played, then both groups, then does everything in one guarded statement. A write that loses the race answers 409.
   - `Db.batch` now resolves to each statement's rows, so a batch can tell whether its guarded write ran.
   - Moving out of a personal group leaves it in place, empty. An import batch can end up with games in several groups; undo still deletes all of them.
   - Duplicates: same `played_on` (or both undated) and the same (player, faction, points) seats; VP target, notes and "ended early" are ignored. At most 50 sets. Members and admins (`GET /api/groups/:id/duplicate-games`).
   - Admin: `GET /api/admin/groups` (not in the first plan) lists every group for the merge page. Adding a member who's already in the group changes nothing, even for an owner. A merge adds source members who aren't in the target yet; with "keep owners", source owners become (or stay) target owners.
   - Web: `/groups/:id/move-in` (source picker of groups you own, mapping table with pick boxes, live preview, "Pick them" for blocking games, duplicates after the move), a "Players and games" section on the group page (move-in link and duplicates), "Add a user (admin)" on the group page, and `/admin/groups/merge`. The move-in page lists only groups you own as sources; admins merge other groups from the admin page.
5. **V2.4 Claims per group.** One claim per group, claimant-only rename, "My stats" across groups.
6. **V2.5 Head-to-head.**
7. **V2.6 Elo ratings.**

### Later (v2.x or v3): game detail
Objectives scored, round timing, and map/seats all add data entry to the game form and need their own tables (`objectives` seed, `game_objectives`, `game_rounds`, seat position / map string). They're independent of groups. Plan them once V2.1–2.4 are in use, starting with whichever the group actually wants to record.

## Decision log
- 2026-12-04: Every roster is a group; players and games belong to a group. Each user has a personal group.
- 2026-12-04: Any group member can edit any game in the group. Deleting stays with the logger, group owners and admins.
- 2026-12-04: Claiming a player requires membership in that player's group. One claim per user per group. Only the claimant (or an admin) renames a claimed player.
- 2026-12-04: Moving players into a group requires owning the source group and being a member of the target group.
- 2026-12-04: Order after V2.4: head-to-head → Elo → game detail.
- 2026-12-04: No real people's names in new docs, tests or UI copy. Use placeholders such as "Player A" or the existing test names (Ana, Ben, Marc, Jess). Names already committed stay as they are.
- 2026-12-04: V2.1: until 0007, admins add players, games and imports only to groups they're in (see the V2.1 notes). Removing a claim moves from the roster owner to a group owner.
- 2026-12-04: Admins can add a user to a group directly and merge one group into another, without invite links. Ships in V2.3.
- 2026-12-04: V2.2: claiming requires group membership from V2.2 (not V2.4), because 0007 allows one claim per group.
- 2026-12-04: V2.2.1: owners and admins can delete a group, but only when it has no games and isn't the caller's only group. Ships before V2.3.

## Appendix: how invites work
1. A group owner opens the group page and clicks **Create invite link**. The API stores a random token with an expiry (7 days by default) and returns `https://…/join/<token>`.
2. The owner sends the link however they like (text, Discord). The app sends no email.
3. The invitee opens the link. Anyone can see the preview: group name and member count. To join they must be signed in. A signed-out visitor goes through the normal email-code sign-in (which creates an account on first use) and comes back to the same `/join/<token>` page.
4. They click **Join**. `POST /api/invites/:token/accept` checks the token isn't expired or revoked and adds them to `group_members` as `member`. Joining twice does nothing.
5. A link works for any number of people until it expires or the owner revokes it. Revoking a link doesn't remove anyone who already joined.
6. After joining, the member can log games with the group's players and, if they own a personal roster with duplicates, use **Move players into group**.
