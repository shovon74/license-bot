import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import worker from "../src/index.js";
import { findValidLicense } from "../src/licenses.js";
import { createTestDb } from "../testing/d1.js";

const SUPER = 42;
const ALICE = 100;
const PHONE = "8801700000001";
const HWID = "ABCDEF1234567890ABCDEF1234567890";
const realFetch = globalThis.fetch;
let env;
let sent;

beforeEach(() => {
  env = {
    BOT_TOKEN: "123:dummy",
    ADMIN_USER_ID: String(SUPER),
    SIGNING_KEY: "dummy-signing-key",
    WEBHOOK_SECRET: "hook",
    DB: createTestDb(),
  };
  sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).text);
    return new Response("{}");
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function send(from, content, chatType = "private") {
  const start = sent.length;
  const message = { chat: { id: from, type: chatType }, from: { id: from } };
  Object.assign(message, typeof content === "string" ? { text: content } : content);
  const response = await worker.fetch(
    new Request("https://worker.test/", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "hook" },
      body: JSON.stringify({ message }),
    }),
    env,
  );
  assert.equal(response.status, 200);
  return sent.slice(start);
}

const contact = (userId, phone = PHONE) => ({ contact: { phone_number: phone, user_id: userId } });

async function addLinkedAlice(limits = "5 365 365") {
  await send(SUPER, `/addadmin +${PHONE} ${limits}`);
  await send(ALICE, contact(ALICE));
}

test("super admin gen records the license", async () => {
  await send(SUPER, `/gen ${HWID} 30`);
  const row = await findValidLicense(env.DB, HWID, Date.now());
  assert.ok(row);
  assert.equal(row.issued_by, SUPER);
  assert.ok(row.license_key.startsWith("K02-"));
});

test("admin is blocked when an unexpired license exists for the HWID", async () => {
  await addLinkedAlice();
  await send(SUPER, `/gen ${HWID} 30`); // super admin issues first

  const reply = await send(ALICE, `/gen ${HWID} 10`);
  assert.match(reply[0], /already has a license valid until/);
  assert.match(reply[0], /super admin for an early renewal/);
  assert.equal(reply.length, 1); // no key sent

  const { results } = await env.DB.prepare("SELECT used FROM admins WHERE phone = ?").bind(PHONE).all();
  assert.equal(results[0].used, 0); // quota not burned
});

test("admin can gen a fresh HWID and it is recorded", async () => {
  await addLinkedAlice();
  const reply = await send(ALICE, `/gen ${HWID} 10`);
  assert.match(reply[0], /License Generated/);
  const row = await findValidLicense(env.DB, HWID, Date.now());
  assert.equal(row.issued_by, ALICE);

  const { results } = await env.DB.prepare("SELECT used FROM admins WHERE phone = ?").bind(PHONE).all();
  assert.equal(results[0].used, 1);
});

test("super admin can renew the same HWID early; row is overwritten", async () => {
  await send(SUPER, `/gen ${HWID} 10`);
  const first = await findValidLicense(env.DB, HWID, Date.now());
  await send(SUPER, `/gen ${HWID} 365`);
  const second = await findValidLicense(env.DB, HWID, Date.now());
  assert.ok(second.expires_at > first.expires_at);

  const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM licenses WHERE hwid = ?").bind(HWID).all();
  assert.equal(results[0].n, 1); // upsert, not a duplicate
});

test("admin can gen once the previous license has expired", async () => {
  await addLinkedAlice();
  // Insert an already-expired license for this HWID.
  await env.DB.prepare(
    "INSERT INTO licenses (hwid, license_key, expires_at, issued_by, issued_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(HWID, "K02-OLD", Date.now() - 1000, SUPER, Date.now() - 2000).run();

  const reply = await send(ALICE, `/gen ${HWID} 10`);
  assert.match(reply[0], /License Generated/);
});
