import { join } from "node:path";
import { createApp } from "./app";
import { defaultDatabasePath, parseAppEdition } from "./config";

const edition = parseAppEdition(process.env.APP_EDITION);
const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "0.0.0.0";
const production = process.env.NODE_ENV === "production";
const appOrigin = process.env.APP_ORIGIN ?? (production ? undefined : `http://localhost:${port}`);
if (!appOrigin) throw new Error("APP_ORIGIN is required in production");

if (process.env.DATA_DIRECTORY !== undefined && !process.env.DATA_DIRECTORY.trim()) {
  throw new Error("DATA_DIRECTORY must not be empty");
}
if (process.env.DATABASE_PATH !== undefined && !process.env.DATABASE_PATH.trim()) {
  throw new Error("DATABASE_PATH must not be empty");
}
const dataDirectory = process.env.DATA_DIRECTORY?.trim() ?? join(import.meta.dir, "../data");
const dbPath = process.env.DATABASE_PATH ?? defaultDatabasePath(edition, dataDirectory);

const app = await createApp({
  port,
  hostname,
  dbPath,
  edition,
  appOrigin,
  allowSameHostOrigin: !production && !process.env.APP_ORIGIN,
  adminToken: process.env.ADMIN_TOKEN,
  privacyContactEmail: process.env.PRIVACY_CONTACT_EMAIL,
  webAppOrigin: process.env.WEB_APP_ORIGIN,
  production,
});
console.log(`Impostor Party listening at ${app.url}`);
const shutdown = async () => { await app.close(); process.exit(0); };
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
