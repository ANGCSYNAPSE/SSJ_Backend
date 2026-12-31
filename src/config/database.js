import { postgres } from "./postgres.js";
import { neon, types } from "@neondatabase/serverless";
import { env } from "./env.js";

// Existing Neon environments keep their HTTP driver.
export const sql = new URL(env.databaseUrl).hostname.endsWith(".rds.amazonaws.com")
  ? postgres(env.databaseUrl)
  : neon(env.databaseUrl);

// A DATE column (a birthday, an anniversary) is a calendar day, with no time or zone. Kept as "YYYY-MM-DD", it never moves:
// turned into a JavaScript Date at local midnight it would read as the day before once written out in UTC (Indian time is
// ahead of UTC).
types.setTypeParser(1082, (value) => value);

/** Verifies connectivity at boot so a bad DATABASE_URL fails loudly. */
export async function assertDatabaseConnection() {
  const [row] = await sql`SELECT NOW() AS now`;
  return row.now;
}
