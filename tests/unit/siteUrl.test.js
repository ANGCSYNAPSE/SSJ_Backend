import { test } from "node:test";
import assert from "node:assert/strict";
import { siteUrlFrom } from "../../src/config/env.js";

test("the live server never hands out a localhost link", () => {
  for (const value of [undefined, "", "http://localhost:3000", "http://localhost:3000/", "http://127.0.0.1:3000"]) {
    assert.equal(siteUrlFrom(value, "production"), "https://www.shyamjagat.com");
  }
});

test("a real address is kept, without a trailing slash", () => {
  assert.equal(siteUrlFrom("https://example.org/", "production"), "https://example.org");
});

test("development still uses localhost", () => {
  assert.equal(siteUrlFrom(undefined, "development"), "http://localhost:3000");
  assert.equal(siteUrlFrom("http://localhost:3000/", undefined), "http://localhost:3000");
});
