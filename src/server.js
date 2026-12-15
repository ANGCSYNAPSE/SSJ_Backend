import app from "./app.js";
import { env, isProduction } from "./config/env.js";
import { assertDatabaseConnection } from "./config/database.js";

async function start() {
  try {
    await assertDatabaseConnection();
    console.log("Database connection established.");
  } catch (error) {
    console.error("Could not connect to the database:", error.message);
    process.exit(1);
  }

  const server = app.listen(env.port, () => {
    // The API only listens on this machine's port; on the live server Nginx passes the public address to it.
    console.log(`API listening on port ${env.port} (${env.nodeEnv} mode)`);
    if (!isProduction || process.env.API_DOCS === "on") {
      console.log(`API docs at http://localhost:${env.port}/api/docs`);
    }
  });

  const shutdown = (signal) => {
    console.log(`\n${signal} received, shutting down.`);
    server.close(() => process.exit(0));
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start();
