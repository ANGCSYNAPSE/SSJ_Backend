// Who an admin message reaches (Phase 8): the team filters build one well-formed query.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { db, resetDb } from "./support/fakeDatabase.mjs";

const { audienceUserIds } = await import("../../src/services/audience.service.js");

beforeEach(() => resetDb(() => [{ id: "u1" }]));

/** Runs the audience and returns its query, checking that every $n has exactly one value. */
async function queryFor(segment) {
  await audienceUserIds({ mode: "segment", segment });
  const { text, params } = db.log.at(-1);
  const used = [...new Set([...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  assert.deepEqual(used, params.map((_, i) => i + 1), "every placeholder has exactly one value");
  return { text, params };
}

describe("team audiences", () => {
  it("a team reaches people with an approved appointment in it", async () => {
    const { text } = await queryFor({ teams: ["national"] });
    assert.match(text, /team_appointments ta JOIN org_bodies tb/);
    assert.match(text, /ta\.status = 'approved'/);
  });

  it("team, designation and body apply to the same appointment (Presidents in Rajasthan), with the body's whole subtree", async () => {
    const { text, params } = await queryFor({ teams: ["national"], designationIds: ["d1"], bodyId: "b1", volunteer: "yes" });
    assert.equal((text.match(/team_appointments/g) || []).length, 1);
    assert.match(text, /WITH RECURSIVE below/);
    assert.deepEqual(params, [["national"], ["d1"], "b1"]);
  });

  it("without team filters, teams are left out of the query", async () => {
    const { text } = await queryFor({ volunteer: "no" });
    assert.doesNotMatch(text, /team_appointments/);
  });

  it("admins and blocked accounts are never in a segment", async () => {
    const { text } = await queryFor({ teams: ["management"] });
    assert.match(text, /u\.role <> 'admin'/);
    assert.match(text, /u\.is_blocked = FALSE/);
  });
});

describe("events announced to team members", () => {
  it("an event with a team audience tells exactly those team members", async () => {
    const { announce } = await import("../../src/services/events.service.js");
    const event = {
      id: "e1", slug: "e1", title: "Team meeting", status: "published", start_date: "2026-12-20T10:00:00Z", end_date: null, city: "Jaipur", location: "Jaipur",
      audience: ["team"], audience_users: [], audience_team: { teams: ["national"], designationIds: ["d1"], bodyId: null }, allow_attendees: true,
      volunteers_needed: 0, artists_needed: 0, announced_at: null,
    };
    const told = [];
    resetDb((q, params) => {
      if (q.startsWith("UPDATE events e SET announced_at")) return [event];
      if (q.includes("team_appointments ta")) {
        assert.deepEqual(params, [["national"], ["d1"]]);
        return [{ id: "p1" }, { id: "p2" }];
      }
      if (q.startsWith("INSERT INTO notifications")) {
        told.push(...params[0]);
        return params[0].map((id) => ({ id }));
      }
      return [];
    });
    await announce("e1");
    assert.deepEqual([...told].sort(), ["p1", "p2"]);
  });
});
