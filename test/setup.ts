// Preloaded before every test file (bunfig.toml). Tests must never read or write the person's real
// Tack settings, keys or receipts, so the config directory always points at a fresh temporary folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.TACK_CONFIG_DIR = mkdtempSync(join(tmpdir(), "tack-test-config-"));
