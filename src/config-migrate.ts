import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { configDir, legacyConfigDir } from "./paths.ts";

/**
 * Moves state from the old config directory (~/.config/minimal-harness) into the new one (~/.config/tack)
 * on first run. Files keep their modes; an entry that already exists in the new directory is left in the old one.
 * Skipped when TACK_CONFIG_DIR points somewhere else. Returns the names moved.
 */
export function migrateConfig(): string[] {
  const dir = configDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const legacy = legacyConfigDir();
  if (process.env.TACK_CONFIG_DIR || legacy === dir || !existsSync(legacy) || !lstatSync(legacy).isDirectory()) return [];
  const moved: string[] = [];
  for (const name of readdirSync(legacy)) {
    if (existsSync(join(dir, name))) continue;
    renameSync(join(legacy, name), join(dir, name));
    moved.push(name);
  }
  if (readdirSync(legacy).length === 0) rmdirSync(legacy);
  return moved;
}
