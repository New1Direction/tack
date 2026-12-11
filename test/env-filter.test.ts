import { expect, test } from "bun:test";
import { filterEnv } from "../src/env-filter.ts";

test("credential-looking variables are removed by name or by value; ordinary ones stay", () => {
  const { env, removed } = filterEnv({
    PATH: "/usr/bin", HOME: "/h", PWD: "/w", LANG: "en_US.UTF-8", TERM: "xterm", NODE_ENV: "test", EDITOR: "vim",
    AWS_REGION: "us-east-1", AUTHOR: "ares", TOKENIZERS_PARALLELISM: "false", TERM_SESSION_ID: "w0t0p0",
    GITHUB_TOKEN: "x", GH_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", AWS_ACCESS_KEY_ID: "x", AWS_SESSION_TOKEN: "x",
    DB_PASSWORD: "x", SSH_AUTH_SOCK: "/tmp/agent", STRIPE_API_KEY: "x", NPM_TOKEN: "x", MY_SECRET: "x",
    DATABASE_URL: "postgres://app:hunter2hunter2@db:5432/app",
    SOME_CONFIG: "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  });
  expect(Object.keys(env).sort()).toEqual(["AUTHOR", "AWS_REGION", "EDITOR", "HOME", "LANG", "NODE_ENV", "PATH", "PWD", "TERM", "TERM_SESSION_ID", "TOKENIZERS_PARALLELISM"]);
  expect(removed).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "DATABASE_URL", "DB_PASSWORD",
    "GH_TOKEN", "GITHUB_TOKEN", "MY_SECRET", "NPM_TOKEN", "SOME_CONFIG", "SSH_AUTH_SOCK", "STRIPE_API_KEY"]);
});

test("--keep-env keeps a named variable", () => {
  const { env, removed } = filterEnv({ GITHUB_TOKEN: "x", NPM_TOKEN: "y" }, ["NPM_TOKEN"]);
  expect(env).toEqual({ NPM_TOKEN: "y" });
  expect(removed).toEqual(["GITHUB_TOKEN"]);
});
