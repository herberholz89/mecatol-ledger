CREATE TABLE "group_invites" (
	"token" text PRIMARY KEY NOT NULL,
	"group_id" integer NOT NULL,
	"created_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "group_members" (
	"group_id" integer NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_members_group_id_user_id_pk" PRIMARY KEY("group_id","user_id"),
	CONSTRAINT "group_members_role_check" CHECK ("group_members"."role" in ('owner', 'member'))
);
--> statement-breakpoint
CREATE TABLE "groups" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "groups_name_check" CHECK ("groups"."name" = btrim("groups"."name") and char_length("groups"."name") between 1 and 60)
);
--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "group_id" integer;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "updated_by" uuid;--> statement-breakpoint
ALTER TABLE "players" ADD COLUMN "group_id" integer;--> statement-breakpoint
ALTER TABLE "group_invites" ADD CONSTRAINT "group_invites_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_invites" ADD CONSTRAINT "group_invites_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_user_id_app_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_members_user_idx" ON "group_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_updated_by_app_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "players" ADD CONSTRAINT "players_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "games_group_idx" ON "games" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "players_group_idx" ON "players" USING btree ("group_id");--> statement-breakpoint
-- Hand-written from here: the backfill, then the view.
-- One personal group per existing user, named as src/db/groups.ts names new ones.
INSERT INTO "groups" ("name", "created_by")
SELECT coalesce(nullif(btrim(left(btrim("display_name"), 50)), ''), 'Unnamed player') || '''s games', "id"
FROM "app_users" ORDER BY "created_at", "id";--> statement-breakpoint
INSERT INTO "group_members" ("group_id", "user_id", "role")
SELECT "id", "created_by", 'owner' FROM "groups";--> statement-breakpoint
-- Each user has exactly one group at this point, so created_by identifies it.
UPDATE "players" p SET "group_id" = g."id" FROM "groups" g WHERE g."created_by" = p."created_by";--> statement-breakpoint
UPDATE "games" x SET "group_id" = g."id" FROM "groups" g WHERE g."created_by" = x."created_by";--> statement-breakpoint
-- seat_results as in 0005, plus group_id at the end.
CREATE OR REPLACE VIEW "seat_results" AS
SELECT
	gp.game_id,
	gp.player_id,
	gp.faction_id,
	gp.points,
	gp.is_winner,
	gs.player_count,
	gs.played_on,
	gs.created_by,
	g.group_id
FROM game_players gp
JOIN game_summary gs USING (game_id)
JOIN games g ON g.id = gp.game_id;
