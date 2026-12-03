// Checks SQL against a real database WITHOUT running it: each query is PREPAREd (parsed and type-checked only) inside a
// READ ONLY transaction that is rolled back, so nothing is read or written. It catches what the unit tests' stand-in
// database cannot: a misspelt column, a missing table, or a value whose type Postgres cannot work out.
//
//   node scripts/check-sql.mjs                      the fixed queries written in src/ (sql`...`, one`...`, many`...`)
//   node scripts/check-sql.mjs /tmp/q.jsonl         also the queries recorded by the tests (see below)
//
// To record the queries the code builds at run time:
//   SQL_DUMP=/tmp/q.jsonl npm run test:unit
//   SQL_DUMP=/tmp/q.jsonl node --import ./tests/unit/support/register.mjs tests/unit/support/harvest.mjs
import "dotenv/config";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import pg from "pg";

const root = new URL("..", import.meta.url).pathname;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".js") ? [path] : [];
  });
}

const found = [];
for (const file of files(join(root, "src"))) {
  const src = readFileSync(file, "utf8");
  const re = /(?:\bsql|\bone|\bmany)\(\s*`([\s\S]*?)`/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[1].includes("${")) continue; // built in code: covered by the recorded queries
    found.push({ where: `${relative(root, file)}:${src.slice(0, m.index).split("\n").length}`, text: m[1] });
  }
}
const dumpFile = process.argv[2];
if (dumpFile) {
  const seen = new Set();
  for (const line of readFileSync(dumpFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const text = JSON.parse(line);
    if (seen.has(text)) continue;
    seen.add(text);
    found.push({ where: "recorded", text });
  }
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const problems = [];
await client.query("BEGIN READ ONLY");
for (const [i, q] of found.entries()) {
  await client.query("SAVEPOINT q");
  try {
    await client.query(`PREPARE sj_check_${i} AS ${q.text}`);
    await client.query(`DEALLOCATE sj_check_${i}`);
    await client.query("RELEASE SAVEPOINT q");
  } catch (error) {
    problems.push({ ...q, error: error.message });
    await client.query("ROLLBACK TO SAVEPOINT q");
  }
}
await client.query("ROLLBACK");
await client.end();

console.log(`checked ${found.length} queries: ${found.length - problems.length} fine, ${problems.length} with problems`);
for (const p of problems) console.log(`\n✖ ${p.where}\n  ${p.error}\n  ${p.text.replace(/\s+/g, " ").slice(0, 260)}`);
process.exit(problems.length ? 1 : 0);
