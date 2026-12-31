import test from "node:test";
import assert from "node:assert/strict";
import { createSql } from "../../src/config/postgres.js";

function fixture() {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push([text, values]);
      if (text === "bad") throw new Error("failed");
      return { rows: [1] };
    },
    release() { calls.push(["released"]); },
  };
  return { calls, sql: createSql({ connect: async () => client, query: client.query }) };
}

test("parameter binding and promise methods", async () => {
  const { calls, sql } = fixture();
  const q = sql`SELECT ${"a'b"}, ${2}`;
  assert.deepEqual(await q, [1]);
  await q.then(rows => rows[0]);
  assert.deepEqual(calls, [["SELECT $1, $2", ["a'b", 2]]]);
  assert.deepEqual(await sql("bad").catch(() => []), []);
});

test("callback and array transactions use one client", async () => {
  for (const callback of [true, false]) {
    const { calls, sql } = fixture();
    const batch = tx => [tx`SELECT 1`, tx("SELECT $1", [2])];
    assert.deepEqual(await sql.transaction(callback ? batch : batch(sql)), [[1], [1]]);
    assert.deepEqual(calls.map(c => c[0]), ["BEGIN", "SELECT 1", "SELECT $1", "COMMIT", "released"]);
  }
});

test("failure rolls back and skips further statements", async () => {
  const { calls, sql } = fixture();
  await assert.rejects(sql.transaction([sql("bad"), sql("skip")]), /failed/);
  assert.deepEqual(calls.map(c => c[0]), ["BEGIN", "bad", "ROLLBACK", "released"]);
});
