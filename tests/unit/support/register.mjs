// Loaded before every unit test (npm run test:unit). Unit tests never touch a database: the module that connects to Neon is
// swapped for a stand-in (fakeDatabase.mjs) that each test programs with the answers it needs.
import { register } from "node:module";

// env.js insists on these; the values are never used to connect to anything.
process.env.DATABASE_URL = "postgresql://unit:test@unit.invalid/unit";
process.env.JWT_ACCESS_SECRET ??= "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET ??= "unit-test-refresh-secret";
process.env.NODE_ENV ??= "test";

register("./hooks.mjs", import.meta.url);
