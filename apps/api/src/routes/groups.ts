import { groupsQuerySchema } from '@mecatol/shared';
import { Hono } from 'hono';
import { requireUser } from '../auth/middleware.js';
import { getDb } from '../db/connections.js';
import { listMyGroups } from '../db/groups.js';
import type { AppEnv } from '../env.js';
import { parseOr400 } from '../http-error.js';

export const groupsRoute = new Hono<AppEnv>()
  /** `?mine=true`: the groups you're in. The first call creates your personal group. */
  .get('/', requireUser, async (c) => {
    parseOr400(groupsQuerySchema, c.req.query());
    return c.json(await listMyGroups(getDb(c.env.DATABASE_URL), c.var.user.id));
  });
