import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";
import worker, { generateLicense } from "../src/index.js";
import { createTestDb } from "../testing/d1.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const env = {
  BOT_TOKEN: "123:dummy",
  ADMIN_USER_ID: "42",
  SIGNING_KEY: "dummy-signing-key",
  WEBHOOK_SECRET: "hook",
  DB: createTestDb(),
};
const realFetch = globalThis.fetch;
let sent;

beforeEach(() => {
  sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).text);
    return new Response("{}");
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function post(text, { from = 42, secret = "hook", environment = env } = {}) {
  return worker.fetch(
    new Request("https://worker.test/", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ message: { text, chat: { id: 7 }, from: { id: from } } }),
    }),
    environment,
  );
}

test("keys match the Python generator", async () => {
  const script = [
    "import sys, datetime, generate_license as g",
    "g.SECRET_KEY = sys.argv[1]",
    "print(g.generate_license(sys.argv[2], datetime.datetime.fromisoformat(sys.argv[3])))",
  ].join("\n");
  for (const [hwid, date] of [
    ["ABCDEF12", "2027-01-28"],
    ["0123456789ABCDEF0123456789ABCDEF", "2028-02-29"],
    ["abc", "2026-12-31"],
    ["UNKNOWN-1234", "9999-12-31"],
  ]) {
    const expected = execFileSync("python", ["-c", script, env.SIGNING_KEY, hwid, date], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim();
    assert.equal(await generateLicense(hwid, new Date(`${date}T12:00:00Z`), env.SIGNING_KEY), expected);
  }
});

test("admin gets the key in two messages", async () => {
  assert.equal((await post("/gen ABCDEF12 10")).status, 200);
  assert.equal(sent.length, 2);
  const key = await generateLicense("ABCDEF12", new Date(Date.now() + 10 * 86400000), env.SIGNING_KEY);
  assert.equal(sent[1], `<code>${key}</code>`);
});

test("non-admin gets no key", async () => {
  await post("/gen ABCDEF12 10", { from: 43 });
  assert.deepEqual(sent, ["Unauthorized. You do not have permission to use this service."]);
});

test("wrong webhook secret is rejected", async () => {
  assert.equal((await post("/gen ABCDEF12", { secret: "wrong" })).status, 403);
  assert.equal(sent.length, 0);
});

test("missing signing key never signs", async () => {
  const response = await post("/gen ABCDEF12", { environment: { ...env, SIGNING_KEY: undefined } });
  assert.equal(response.status, 500);
  assert.equal(sent.length, 0);
});

test("bad input is handled", async () => {
  await post("/gen");
  assert.match(sent[0], /^Usage/);
  sent = [];
  await post("/gen ABCDEF12 abc");
  assert.match(sent[0], /^Invalid number of days/);
  assert.match(sent[1], /\(30 days\)/);
  sent = [];
  await post("/gen ABCDEF12 99999999999");
  assert.deepEqual(sent, ["Error generating license: date value out of range"]);
});
