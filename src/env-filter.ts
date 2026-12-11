/**
 * Removes credentials from the environment the model's commands get. A variable goes if its name looks
 * like a credential (GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY, DB_PASSWORD, SSH_AUTH_SOCK...) or its value
 * contains a known secret pattern (a key, a token, a password in a URL). `--keep-env NAME` keeps one.
 */
import { redactText } from "./redact.ts";

const CREDENTIAL_NAME = /(^|_)(TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|APIKEY|API_KEY|ACCESS_KEY|ACCESS_KEY_ID|PRIVATE_KEY|SECRET_KEY|SIGNING_KEY|CREDENTIAL|CREDENTIALS|AUTH|AUTH_SOCK|COOKIE)(_|$)/i;

export interface FilteredEnv {
  env: NodeJS.ProcessEnv;
  /** Names removed, sorted; never their values. */
  removed: string[];
}

export function filterEnv(env: NodeJS.ProcessEnv, keep: readonly string[] = []): FilteredEnv {
  const out: NodeJS.ProcessEnv = {};
  const removed: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const looksSecret = CREDENTIAL_NAME.test(name) || redactText(value, name).hits.length > 0;
    if (looksSecret && !keep.includes(name)) removed.push(name);
    else out[name] = value;
  }
  return { env: out, removed: removed.sort() };
}
