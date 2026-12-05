-- Hand-written backfill first: rows written by the Worker from before V2.1 (between 0006 and the
-- V2.1 deploy, or after a rollback) have no group. Same idea as 0006, for those rows only.
-- Users who aren't in any group get a personal group, named as src/db/groups.ts names new ones.
INSERT INTO "groups" ("name", "created_by")
SELECT coalesce(nullif(btrim(left(btrim(u."display_name"), 50)), ''), 'Unnamed player') || '''s games', u."id"
FROM "app_users" u
WHERE NOT EXISTS (SELECT 1 FROM "group_members" m WHERE m."user_id" = u."id")
ORDER BY u."created_at", u."id";--> statement-breakpoint
INSERT INTO "group_members" ("group_id", "user_id", "role")
SELECT g."id", g."created_by", 'owner' FROM "groups" g
WHERE NOT EXISTS (SELECT 1 FROM "group_members" m WHERE m."group_id" = g."id");--> statement-breakpoint
-- A user's personal group is the oldest one they created (nobody could create others before V2.2).
UPDATE "players" p SET "group_id" = (SELECT min(g."id") FROM "groups" g WHERE g."created_by" = p."created_by")
WHERE p."group_id" IS NULL;--> statement-breakpoint
UPDATE "games" x SET "group_id" = (SELECT min(g."id") FROM "groups" g WHERE g."created_by" = x."created_by")
WHERE x."group_id" IS NULL;--> statement-breakpoint
-- Generated from here. The new indexes keep the old names: V2.1 code matches unique violations by them.
DROP INDEX "players_roster_name_unique";--> statement-breakpoint
DROP INDEX "one_player_per_user";--> statement-breakpoint
ALTER TABLE "games" ALTER COLUMN "group_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "players" ALTER COLUMN "group_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "players_roster_name_unique" ON "players" USING btree ("group_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "one_player_per_user" ON "players" USING btree ("group_id","user_id") WHERE "players"."user_id" is not null;
