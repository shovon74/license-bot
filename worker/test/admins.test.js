import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { findByPhone } from "../src/admins.js";
import worker, { generateLicense } from "../src/index.js";
import { createTestDb } from "../testing/d1.js";

const SUPER = 42;
const ALICE = 100;
const BOB = 200;
const PHONE = "8801700000001";
const DAY_MS = 86400000;
const realFetch = globalThis.fetch;
const realNow = Date.now;
let env;
let sent;
let failSends;

beforeEach(() => {
  env = {
    BOT_TOKEN: "123:dummy",
    ADMIN_USER_ID: String(SUPER),
    SIGNING_KEY: "dummy-signing-key",
    WEBHOOK_SECRET: "hook",
    DB: createTestDb(),
  };
  sent = [];
  failSends = false;
  globalThis.fetch = async (_url, init) => {
    if (failSends) return new Response("blocked", { status: 403 });
    sent.push(JSON.parse(init.body));
    return new Response("{}");
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

// Sends one message and returns the texts the bot replied with.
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
  return sent.slice(start).map((m) => m.text);
}

const contact = (userId, phone = PHONE) => ({ contact: { phone_number: phone, user_id: userId } });
const used = async () => (await findByPhone(env.DB, PHONE)).used;

async function addLinkedAlice(limits = "2 30 60") {
  await send(SUPER, `/addadmin +${PHONE} ${limits}`);
  const [reply] = await send(ALICE, contact(ALICE));
  assert.match(reply, /confirmed/);
}

test("super admin adds, lists, edits and removes", async () => {
  assert.match((await send(SUPER, "/admins"))[0], /No admins/);
  assert.match((await send(SUPER, "/addadmin +880 1700-000001 50 30 365"))[0], /Admin added/);
  assert.match((await send(SUPER, `/addadmin ${PHONE} 5 5 5`))[0], /already an admin/);
  assert.match((await send(SUPER, "/admins"))[0], /\+8801700000001<\/b> \(not linked yet\)\nUsed: 0\/50/);
  assert.match((await send(SUPER, `/editadmin ${PHONE} 60 10 90`))[0], /Used: 0\/60[\s\S]*days: 90/);
  assert.match((await send(SUPER, `/removeadmin +${PHONE}`))[0], /removed/);
  assert.match((await send(SUPER, `/removeadmin +${PHONE}`))[0], /not an admin/);
  assert.match((await send(SUPER, `/editadmin ${PHONE} 60 10 90`))[0], /not an admin/);
});

test("bad admin values are refused", async () => {
  for (const args of ["", PHONE, `${PHONE} 50 30`, "123 50 30 365", "01700000001 50 30 365",
    `${PHONE} 0 30 365`, `${PHONE} 50 -1 365`, `${PHONE} 50 30 1.5`, `${PHONE} 50 99999 365`]) {
    assert.match((await send(SUPER, `/addadmin ${args}`))[0], /^Usage/, args);
  }
  assert.match((await send(SUPER, "/admins"))[0], /No admins/);
});

test("an 11th admin is refused", async () => {
  for (let i = 0; i < 10; i++) await send(SUPER, `/addadmin 88017000000${10 + i} 5 5 5`);
  assert.match((await send(SUPER, "/addadmin 8801700000099 5 5 5"))[0], /already have 10 admins/);
  await send(SUPER, "/removeadmin 8801700000010");
  assert.match((await send(SUPER, "/addadmin 8801700000099 5 5 5"))[0], /Admin added/);
});

test("management commands need the super admin", async () => {
  await addLinkedAlice();
  for (const from of [ALICE, BOB]) {
    for (const command of [`/addadmin 8801700000002 9 9 9`, `/editadmin ${PHONE} 999 9 9`, `/removeadmin ${PHONE}`, "/admins"]) {
      assert.match((await send(from, command))[0], /^Unauthorized/);
    }
  }
  assert.equal((await findByPhone(env.DB, PHONE)).license_limit, 2);
});

test("linking needs the sender's own registered number", async () => {
  await send(BOB, "/start");
  assert.equal(sent.at(-1).reply_markup.keyboard[0][0].request_contact, true);
  assert.match((await send(ALICE, contact(ALICE)))[0], /not registered/);

  await send(SUPER, `/addadmin ${PHONE} 2 30 60`);
  assert.match((await send(BOB, contact(ALICE)))[0], /your own number/);
  assert.match((await send(BOB, { contact: { phone_number: PHONE } }))[0], /your own number/);
  assert.equal((await findByPhone(env.DB, PHONE)).user_id, null);

  assert.match((await send(ALICE, contact(ALICE, `+${PHONE}`)))[0], /confirmed/);
  assert.match((await send(BOB, contact(BOB)))[0], /linked to another account/);
  assert.equal((await findByPhone(env.DB, PHONE)).user_id, ALICE);

  await send(SUPER, "/addadmin 8801700000002 2 30 60");
  assert.match((await send(ALICE, contact(ALICE, "8801700000002")))[0], /already linked/);
});

test("the limit allows the last license and refuses the next", async () => {
  await addLinkedAlice();
  const [details, key] = await send(ALICE, "/gen ABCDEF12 60");
  assert.match(details, /Licenses left: 1 of 2/);
  const expected = await generateLicense("ABCDEF12", new Date(Date.now() + 60 * DAY_MS), env.SIGNING_KEY);
  assert.equal(key, `<code>${expected}</code>`);
  // Distinct HWIDs: one active license per HWID, so reusing ABCDEF12 would be blocked instead.
  assert.match((await send(ALICE, "/gen BBBBBBBB"))[0], /\(30 days\)[\s\S]*Licenses left: 0 of 2/);
  assert.match((await send(ALICE, "/gen CCCCCCCC"))[0], /used all 2 licenses/);

  // Editing keeps the used count.
  await send(SUPER, `/editadmin ${PHONE} 3 30 60`);
  assert.match((await send(ALICE, "/start"))[0], /Licenses left: 1 of 3/);
});

test("expired and removed admins are refused", async () => {
  await addLinkedAlice();
  Date.now = () => realNow() + 31 * DAY_MS;
  assert.match((await send(ALICE, "/gen ABCDEF12"))[0], /access expired/);
  Date.now = realNow;
  assert.equal(await used(), 0);
  await send(SUPER, `/removeadmin ${PHONE}`);
  assert.match((await send(ALICE, "/gen ABCDEF12"))[0], /^Unauthorized/);
});

test("bad license days use no quota", async () => {
  await addLinkedAlice("2 30 20");
  for (const days of ["21", "0", "-5", "abc", "1.5"]) {
    assert.deepEqual(await send(ALICE, `/gen ABCDEF12 ${days}`), ["Days must be a whole number from 1 to 20."]);
  }
  assert.equal(await used(), 0);
  assert.match((await send(ALICE, "/gen ABCDEF12"))[0], /\(20 days\)/);
});

test("a failed send gives the license back", async () => {
  await addLinkedAlice();
  failSends = true;
  await send(ALICE, "/gen ABCDEF12");
  assert.equal(await used(), 0);
});

test("simultaneous requests cannot exceed the limit", async () => {
  await addLinkedAlice("3 30 60");
  sent = [];
  await Promise.all(Array.from({ length: 10 }, () => send(ALICE, "/gen ABCDEF12")));
  assert.equal(sent.filter((m) => m.text.includes("License Generated")).length, 3);
  assert.equal(await used(), 3);
});
