// Articles' HTML, uploaded files, and what the live server keeps to itself.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import jwt from "jsonwebtoken";
import { resetDb } from "./support/fakeDatabase.mjs";

resetDb(() => []);
const { cleanHtml } = await import("../../src/utils/cleanHtml.js");
const { realTypeOf } = await import("../../src/utils/fileType.js");
const { default: app } = await import("../../src/app.js");
const { createEventSchema, updateEventSchema } = await import("../../src/validators/events.validator.js");
const { BlogPostModel } = await import("../../src/models/blog.model.js");

describe("an article's HTML", () => {
  it("keeps everything the editor makes", () => {
    for (const html of [
      "<h2>Heading</h2><h3>Smaller</h3><p>One <strong>bold</strong> <em>slanted</em> <u>under</u> <s>struck</s></p>",
      "<ul><li><p>a</p></li></ul><ol><li><p>b</p></li></ol><blockquote><p>q</p></blockquote>",
      '<p><span style="font-size: 18px">big</span></p>',
      '<p>जय श्री श्याम &amp; more &nbsp; 5 &lt; 6</p>',
    ]) assert.equal(cleanHtml(html), html);
    assert.match(cleanHtml('<a href="https://example.com/a?b=1&amp;c=2">x</a>'), /^<a href="https:\/\/example.com\/a\?b=1&amp;c=2"/);
  });

  it("leaves ordinary text as it was written", () => {
    for (const t of ["Come at 5 & bring a friend", "a < b > c", "", "line\nline"]) assert.equal(cleanHtml(t), t);
    assert.equal(cleanHtml(undefined), undefined);
  });

  it("is the same after a second cleaning", () => {
    for (const h of ["<p>a < b</p>", '<img src="https://a.b/c.png" alt=x>', "<p>x<b>y", "<p>&lt;script&gt;</p>"]) assert.equal(cleanHtml(cleanHtml(h)), cleanHtml(h));
  });

  const attacks = [
    "<script>alert(1)</script>", "<SCRIPT SRC=//evil></SCRIPT>", "<script", "<img src=x onerror=alert(1)>", '<img src="https://a/b.png" onload="alert(1)">',
    "<svg onload=alert(1)>", "<svg/onload=alert(1)>", "<iframe src=javascript:alert(1)>", '<a href="javascript:alert(1)">x</a>', '<a href="java&#115;cript:alert(1)">x</a>',
    '<a href="jav\tascript:alert(1)">x</a>', '<a href="&#1;javascript:alert(1)">x</a>', '<a href="data:text/html,<script>alert(1)</script>">x</a>', '<a href="//evil.example">x</a>',
    "<p style=\"background:url(javascript:alert(1))\">x</p>", '<p style="position:fixed;top:0">x</p>', "<form action=//evil><input>", "<math><mtext><img src=x onerror=alert(1)></math>",
    "<scr<script>ipt>alert(1)</script>", "<<script>alert(1)</script>", "<p title='<img src=x onerror=alert(1)>'>x</p>", '<p title="a" onclick=alert(1)>x</p>', "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">",
    "<!--><img src=x onerror=alert(1)>-->", "<style>@import '//evil'</style>", "<base href=//evil>", "<object data=x>", "<template><img src=x onerror=alert(1)></template>", "<a/href=javascript:alert(1)>x</a>", "<x onmouseover=alert(1)>y</x>",
  ];
  it("never lets a script through", () => {
    for (const a of attacks) {
      const out = cleanHtml(`<p>before</p>${a}`);
      const tags = out.match(/<[^>]*>/g) ?? [];
      for (const t of tags) {
        assert.match(t, /^<\/?(p|br|hr|div|span|h[1-6]|strong|b|em|i|u|s|a|img|ul|ol|li|blockquote)\b/, `${a} -> ${out}`);
        assert.doesNotMatch(t, /\son\w+\s*=|javascript:|data:|position|url\(|href="\/\//i, `${a} -> ${out}`);
      }
    }
  });

  it("is cleaned when an article is saved and when one saved earlier is read; an event's description too", async () => {
    let saved;
    resetDb((q, p) => (q.startsWith("INSERT") ? ((saved = p), [{ id: "1" }]) : [{ id: "1", content: "<p>a</p><script>x</script>", title: "t" }]));
    await BlogPostModel.create({ title: "t", content: "<p>a</p><img src=x onerror=x>" });
    assert.deepEqual(saved, ["t", "<p>a</p>"]);
    assert.equal((await BlogPostModel.list())[0].content, "<p>a</p>");
    assert.equal((await BlogPostModel.findById("1")).content, "<p>a</p>");
    resetDb(() => []);
    assert.equal(await BlogPostModel.findById("none"), null);
    assert.equal(updateEventSchema.parse({ description: "<p>a</p><script>x</script>" }).description, "<p>a</p>");
    assert.ok(!("description" in updateEventSchema.parse({ title: "Only the title" })));
    assert.ok(createEventSchema);
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
describe("an uploaded file", () => {
  it("is known by what is in it", () => {
    const b = (s) => Buffer.from(s.padEnd(40, "\0"), "latin1");
    assert.equal(realTypeOf(PNG), "image/png");
    assert.equal(realTypeOf(JPG), "image/jpeg");
    assert.equal(realTypeOf(b("GIF89a")), "image/gif");
    assert.equal(realTypeOf(b("RIFF....WEBPVP8 ")), "image/webp");
    assert.equal(realTypeOf(b("RIFF....WAVEfmt ")), "audio/wav");
    assert.equal(realTypeOf(b("%PDF-1.7")), "application/pdf");
    assert.equal(realTypeOf(b("\0\0\0\x18ftypisom")), "video/mp4");
    assert.equal(realTypeOf(b("\0\0\0\x18ftypM4A ")), "audio/mp4");
    assert.equal(realTypeOf(b("ID3\x03")), "audio/mpeg");
    assert.equal(realTypeOf(Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(40)])), "audio/mpeg");
    assert.equal(realTypeOf(b("PK\x03\x04....word/document.xml")), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  });

  it("is refused when it is anything else, whatever it claims to be", () => {
    for (const s of ["<html><script>alert(1)</script></html>", '<?xml version="1.0"?><svg xmlns="x" onload="alert(1)"/>', "MZ\x90\0 a program with some length", "PK\x03\x04 only a zip file, no document", "\0\0\0\x18ftypheic photo of a phone", "short"])
      assert.equal(realTypeOf(Buffer.from(s, "latin1"), "image/png"), null, s);
  });

  let server;
  let base;
  before(async () => {
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });
  after(() => server.close());
  it("a web page sent as a picture is turned away by the upload address", async () => {
    resetDb((q) => (q.startsWith("SELECT role,") ? [{ role: "devotee", valid_after: null }] : []));
    const token = jwt.sign({ sub: "00000000-0000-4000-8000-0000000000bb", role: "devotee" }, process.env.JWT_ACCESS_SECRET, { expiresIn: "1h" });
    const send = async (text, type) => {
      const form = new FormData();
      form.append("file", new Blob([text], { type }), "photo.png");
      return (await fetch(`${base}/uploads`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form })).status;
    };
    assert.equal(await send("<html><script>alert(1)</script></html>", "image/png"), 400);
    assert.equal(await send('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', "image/svg+xml"), 400);
  });
});

describe("on the live server", () => {
  const run = (code, extra = {}) => {
    const r = spawnSync(process.execPath, ["--import", "./tests/unit/support/register.mjs", "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, ...extra } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim().split("\n").at(-1);
  };
  const LIVE = 'process.env.NODE_ENV = "production"; const R = process.cwd();';
  const sms = `${LIVE} const s = await import(R + "/src/services/sms.service.js"); console.log(s.smsAvailable(), s.codeOnScreen()); process.exit(0)`;
  const docs = `${LIVE} (await import(R + "/tests/unit/support/fakeDatabase.mjs")).resetDb(() => []); const { default: app } = await import(R + "/src/app.js"); const sv = app.listen(0, async () => { const at = "http://127.0.0.1:" + sv.address().port; console.log((await fetch(at + "/api/docs")).status, (await fetch(at + "/api/docs.json")).status); process.exit(0); });`;

  it("a phone code is never shown on the screen: it is texted, or verification is off", () => {
    assert.equal(run(sms, { SMS_PROVIDER: "" }), "false false");
    assert.equal(run(sms, { SMS_PROVIDER: "self" }), "false false");
    assert.equal(run(sms, { SMS_PROVIDER: "msg91", MSG91_AUTH_KEY: "x", MSG91_OTP_TEMPLATE_ID: "y" }), "true false");
    assert.equal(run(sms.replace("production", "development"), { SMS_PROVIDER: "" }), "true true", "in development it is");
  });

  it("the API documentation is hidden, unless it is asked for", () => {
    assert.equal(run(docs, { API_DOCS: "" }), "404 404");
    assert.equal(run(docs, { API_DOCS: "on" }), "200 200");
    assert.equal(run(docs.replace("production", "development"), { API_DOCS: "" }), "200 200");
  });
});
