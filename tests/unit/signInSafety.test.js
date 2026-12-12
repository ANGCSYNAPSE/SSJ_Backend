// Signing in: a wait after five wrong passwords, and the admins' second step (a code by email).
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { resetDb } from "./support/fakeDatabase.mjs";

resetDb(() => []);
const { default: app } = await import("../../src/app.js");
const { forgetAccount } = await import("../../src/middleware/accountStatus.js");
const { mailOutbox } = await import("../../src/services/mail.service.js");

const ME = "00000000-0000-4000-8000-0000000000aa";
const RIGHT = "Right@12345";
const MAX = 5;

let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());

let user;
let tries;
let codes;
let ready;
beforeEach(async () => {
  forgetAccount(ME);
  mailOutbox.length = 0;
  user = { id: ME, full_name: "Asha", email: "asha@example.invalid", mobile: "9876543210", role: "admin", is_blocked: false, password_hash: await bcrypt.hash(RIGHT, 4), two_step: false };
  tries = new Map();
  codes = [];
  ready = true;
  resetDb((q, p) => {
    if (q.includes("sign_in_tries")) {
      if (!ready) throw Object.assign(new Error("no table"), { code: "42P01" });
      if (q.startsWith("DELETE")) return tries.delete(p[0]), [];
      tries.set(p[0], (tries.get(p[0]) ?? 0) + 1);
      return [{ tries: tries.get(p[0]), wait: 600 }];
    }
    if (q.includes("AS on_now")) return [{ on_now: String(user.two_step) }];
    if (q.startsWith("UPDATE users SET two_step")) return (user.two_step = p[1]), [];
    if (q.startsWith("SELECT id, EXTRACT(EPOCH FROM (NOW() - sent_at))")) return codes.filter((c) => c.purpose === p[1]).map((c) => ({ ...c, since_sent: c.age ?? 1, send_count: 1, live: true, in_window: true }));
    if (q.startsWith("INSERT INTO sign_in_codes")) return (codes = [...codes.filter((c) => c.purpose !== p[1]), { user_id: p[0], purpose: p[1], id: p[2], code_hash: p[3], remember: p[4], attempts: 0 }]), [];
    if (q.startsWith("UPDATE sign_in_codes SET attempts")) {
      const c = codes.find((x) => x.id === p[0] && x.purpose === p[1] && !x.expired && x.attempts < p[2]);
      if (!c) return [];
      c.attempts += 1;
      return [c];
    }
    if (q.startsWith("DELETE FROM sign_in_codes")) {
      const found = codes.filter((c) => c.id === p[0]);
      codes = codes.filter((c) => c.id !== p[0]);
      return found;
    }
    if (q.startsWith("SELECT user_id, remember FROM sign_in_codes")) return codes.filter((c) => c.id === p[0]);
    if (q.startsWith("SELECT role,")) return [{ role: user.role, valid_after: null }];
    if (/^SELECT id, full_name.* FROM users/.test(q)) return !p.length || p[0] === user.email || p[0] === ME ? [user] : [];
    if (q.includes("registration_payments")) return [{ paid: 0 }];
    return [];
  });
});

const post = async (path, body, token) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body ?? {}) });
  return { status: res.status, cookie: res.headers.get("set-cookie"), ...(await res.json()) };
};
const login = (password, email = user.email) => post("/auth/login", { email, password });
const codeMailed = () => /code is (\d{6})/.exec(mailOutbox.at(-1)?.text)?.[1];
const other = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, "0");
const signedIn = () => jwt.sign({ sub: ME, role: user.role }, process.env.JWT_ACCESS_SECRET, { expiresIn: "12h" });

describe("too many wrong passwords", () => {
  it("five are answered, the sixth is told to wait, even with the right password", async () => {
    for (let i = 0; i < MAX; i++) assert.equal((await login("Wrong@12345")).status, 401);
    const res = await login(RIGHT);
    assert.equal(res.status, 429);
    assert.match(res.message, /wait 10 minutes/);
    assert.equal(res.cookie, null);
  });

  it("signing in starts the count again", async () => {
    for (let i = 0; i < MAX - 1; i++) await login("Wrong@12345");
    assert.equal((await login(RIGHT)).status, 200);
    for (let i = 0; i < MAX; i++) assert.equal((await login("Wrong@12345")).status, 401);
  });

  it("an email with no account is answered the same way, so it gives nothing away", async () => {
    for (let i = 0; i < MAX; i++) assert.equal((await login("Wrong@12345", "nobody@example.invalid")).status, 401);
    assert.equal((await login("Wrong@12345", "nobody@example.invalid")).status, 429);
    assert.equal((await login(RIGHT)).status, 200, "another account is not affected");
  });

  it("before the database update, signing in works as it did", async () => {
    ready = false;
    for (let i = 0; i < MAX + 2; i++) assert.equal((await login("Wrong@12345")).status, 401);
    assert.equal((await login(RIGHT)).status, 200);
  });

  it("a suspended account is refused, and is not told so without the right password", async () => {
    user.is_blocked = true;
    assert.equal((await login("Wrong@12345")).status, 401);
    const res = await login(RIGHT);
    assert.equal(res.status, 403);
    assert.equal(res.cookie, null);
  });
});

describe("the second step for an admin", () => {
  it("is off until switched on: the password signs in", async () => {
    const res = await login(RIGHT);
    assert.equal(res.status, 200);
    assert.ok(res.data.accessToken);
    assert.equal(res.data.user.admin.twoStep, false);
  });

  it("once on, the password alone gives no session; the emailed code does", async () => {
    user.two_step = true;
    const first = await login(RIGHT);
    assert.equal(first.status, 200);
    assert.equal(first.cookie, null, "no refresh token yet");
    assert.equal(first.data.accessToken, undefined);
    assert.equal(first.data.twoStep.email, "as****@example.invalid");
    assert.ok(!JSON.stringify(first).includes(codeMailed()), "the code is only in the email");

    const wrong = await post("/auth/login/code", { challenge: first.data.twoStep.challenge, code: other(codeMailed()) });
    assert.equal(wrong.status, 400);
    const done = await post("/auth/login/code", { challenge: first.data.twoStep.challenge, code: codeMailed() });
    assert.equal(done.status, 200);
    assert.ok(done.data.accessToken);
    assert.match(done.cookie, /ssj_refresh=/);
    const again = await post("/auth/login/code", { challenge: first.data.twoStep.challenge, code: codeMailed() });
    assert.equal(again.status, 400, "a code works once");
  });

  it("five wrong codes end it, even for the right one", async () => {
    user.two_step = true;
    const { challenge } = (await login(RIGHT)).data.twoStep;
    for (let i = 0; i < 5; i++) await post("/auth/login/code", { challenge, code: other(codeMailed()) });
    assert.equal((await post("/auth/login/code", { challenge, code: codeMailed() })).status, 400);
  });

  it("asked again, a new code replaces the old one", async () => {
    user.two_step = true;
    const { challenge } = (await login(RIGHT)).data.twoStep;
    const old = codeMailed();
    codes[0].age = 60;
    const next = await post("/auth/login/code/resend", { challenge });
    assert.equal(next.status, 200);
    assert.notEqual(next.data.twoStep.challenge, challenge);
    assert.equal((await post("/auth/login/code", { challenge, code: old })).status, 400);
    assert.equal((await post("/auth/login/code", { challenge: next.data.twoStep.challenge, code: codeMailed() })).status, 200);
  });

  it("a wrong password sends no code", async () => {
    user.two_step = true;
    assert.equal((await login("Wrong@12345")).status, 401);
    assert.equal(mailOutbox.length, 0);
  });

  it("a devotee is never asked for it", async () => {
    Object.assign(user, { role: "devotee", two_step: true });
    assert.ok((await login(RIGHT)).data.accessToken);
  });

  it("is switched on with a code that reached the mailbox, and off with the password", async () => {
    const start = await post("/me/two-step/start", {}, signedIn());
    assert.equal(start.status, 200);
    const code = codeMailed();
    assert.equal((await post("/me/two-step/confirm", { challenge: start.data.challenge, code: other(code) }, signedIn())).status, 400);
    assert.equal(user.two_step, false);
    assert.equal((await post("/me/two-step/confirm", { challenge: start.data.challenge, code }, signedIn())).status, 200);
    assert.equal(user.two_step, true);
    assert.equal((await post("/me/two-step/off", { currentPassword: "Wrong@12345" }, signedIn())).status, 400);
    assert.equal(user.two_step, true);
    assert.equal((await post("/me/two-step/off", { currentPassword: RIGHT }, signedIn())).status, 200);
    assert.equal(user.two_step, false);
  });

  it("a code for switching it on cannot be used to sign in", async () => {
    const start = await post("/me/two-step/start", {}, signedIn());
    assert.equal((await post("/auth/login/code", { challenge: start.data.challenge, code: codeMailed() })).status, 400);
  });

  it("a devotee cannot switch it on, and no one signed out can", async () => {
    assert.equal((await post("/me/two-step/start")).status, 401);
    user.role = "devotee";
    assert.equal((await post("/me/two-step/start", {}, signedIn())).status, 403);
  });
});
