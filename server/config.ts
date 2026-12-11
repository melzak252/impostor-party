import { join } from "node:path";
import { APP_EDITION_SCHEMA, type AppEdition } from "../shared/protocol";

export function parseAppEdition(value: string | undefined): AppEdition {
  if (value === undefined) return "web";
  const result = APP_EDITION_SCHEMA.safeParse(value);
  if (!result.success) throw new Error("APP_EDITION must be exactly 'web' or 'play'.");
  return result.data;
}

export function defaultDatabasePath(edition: AppEdition, dataDirectory: string): string {
  const databaseName = edition === "play" ? "impostor-play.sqlite" : "impostor.sqlite";
  return join(dataDirectory, databaseName);
}
