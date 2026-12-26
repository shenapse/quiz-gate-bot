import type { Db } from "../db/client";
import type { Fetch } from "../discord/rest";
import type { Env } from "../env";
import type { Rng } from "../quiz/sampling";

export interface HandlerContext {
  env: Env;
  db: Db;
  fetch: Fetch;
  now: () => Date;
  rng: Rng;
  waitUntil: (task: Promise<unknown>) => void;
}
