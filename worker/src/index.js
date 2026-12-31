import {
  MAX_ADMINS,
  addAdmin,
  editAdmin,
  findByPhone,
  findByUserId,
  giveLicenseBack,
  linkAdmin,
  listAdmins,
  normalizePhone,
  removeAdmin,
  takeLicense,
} from "./admins.js";
import { findValidLicense, recordLicense } from "./licenses.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const REQUIRED_CONFIG = ["BOT_TOKEN", "ADMIN_USER_ID", "SIGNING_KEY", "WEBHOOK_SECRET", "DB"];

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// Must produce the same key as generate_license() in ../../generate_license.py.
export async function generateLicense(hwid, expiry, signingKey) {
  const encoder = new TextEncoder();
  const yyyymmdd = expiry.toISOString().slice(0, 10).replaceAll("-", "");
  const hexExpiry = toHex(encoder.encode(yyyymmdd));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`${hwid}|${hexExpiry}|${signingKey}`),
  );
  const signature = toHex(new Uint8Array(digest)).slice(0, 16);
  const hwidPrefix = Array.from(hwid).slice(0, 8).join("");
  return `K02-${hwidPrefix}-${hexExpiry}-${signature}`;
}

function escapeHtml(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", reply_markup: replyMarkup }),
  });
  if (!response.ok) {
    throw new Error(`sendMessage failed: ${response.status} ${await response.text()}`);
  }
}

const UNAUTHORIZED = "Unauthorized. You do not have permission to use this service.";
const GEN_USAGE = "Usage: /gen &lt;HWID&gt; [&lt;DAYS&gt;]\nExample: /gen ABCDEF12 30";
const PHONE_HELP = "Use the full phone number with country code, for example +8801XXXXXXXXX.";
const SUPER_ADMIN_COMMANDS = ["/addadmin", "/editadmin", "/removeadmin", "/admins"];

function formatDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function licensesLeft(admin) {
  return Math.max(0, admin.license_limit - admin.used);
}

function describeAdmin(admin) {
  const expired = admin.expires_at <= Date.now() ? " (expired)" : "";
  return (
    `<b>+${admin.phone}</b> ${admin.user_id === null ? "(not linked yet)" : "(linked)"}\n` +
    `Used: ${admin.used}/${admin.license_limit}\n` +
    `Access until: ${formatDate(admin.expires_at)}${expired}\n` +
    `Max license days: ${admin.max_license_days}`
  );
}

function describeOwnAccess(admin) {
  return (
    `Licenses left: ${licensesLeft(admin)} of ${admin.license_limit}\n` +
    `Access until: ${formatDate(admin.expires_at)}\n` +
    `Max license days: ${admin.max_license_days}`
  );
}

// Returns why this admin cannot generate a license, or null if they can.
function blockedReason(admin) {
  if (admin.expires_at <= Date.now()) {
    return `Your access expired on ${formatDate(admin.expires_at)}. Contact the super admin.`;
  }
  if (licensesLeft(admin) === 0) {
    return `You have used all ${admin.license_limit} licenses. Contact the super admin.`;
  }
  return null;
}

async function sendLicense(env, chatId, hwid, expiry, days, footer = "") {
  const key = escapeHtml(await generateLicense(hwid, expiry, env.SIGNING_KEY));
  await sendMessage(
    env,
    chatId,
    "✅ <b>License Generated</b>\n\n" +
      `<b>HWID:</b> <code>${escapeHtml(hwid)}</code>\n` +
      `<b>Expiry Date:</b> ${expiry.toISOString().slice(0, 10)} (${days} days)\n\n` +
      `<b>License Key:</b>\n<code>${key}</code>${footer}`,
  );
  return key;
}

async function handleSuperAdminGen(env, chatId, args, userId) {
  if (args.length === 0) return sendMessage(env, chatId, GEN_USAGE);

  let days = 30;
  if (args.length > 1) {
    if (/^[+-]?\d+$/.test(args[1])) {
      days = Number(args[1]);
    } else {
      await sendMessage(env, chatId, "Invalid number of days. Using default 30 days.");
    }
  }

  // Dates are UTC. The key format only has room for four-digit years.
  const now = Date.now();
  const expiry = new Date(now + days * DAY_MS);
  const year = expiry.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) {
    return sendMessage(env, chatId, "Error generating license: date value out of range");
  }

  // The super admin is exempt from the one-active-license-per-HWID block (early renewals go
  // through them), but every key they issue is still recorded so admins stay blocked.
  const key = await sendLicense(env, chatId, args[0], expiry, days);
  await recordLicense(env.DB, {
    hwid: args[0],
    licenseKey: key,
    expiresAt: expiry.getTime(),
    issuedBy: userId,
    issuedAt: now,
  });
  await sendMessage(env, chatId, `<code>${key}</code>`);
}

async function handleAdminGen(env, chatId, admin, args) {
  const blocked = blockedReason(admin);
  if (blocked) return sendMessage(env, chatId, blocked);
  if (args.length === 0) return sendMessage(env, chatId, GEN_USAGE);

  const days = args.length > 1 ? parseCount(args[1], admin.max_license_days) : Math.min(30, admin.max_license_days);
  if (days === null) {
    return sendMessage(env, chatId, `Days must be a whole number from 1 to ${admin.max_license_days}.`);
  }

  const now = Date.now();

  // Checked before any quota is taken, so a blocked request costs the admin nothing.
  // Early renewal is super-admin only, so an unexpired license for this HWID blocks the admin.
  const existing = await findValidLicense(env.DB, args[0], now);
  if (existing) {
    return sendMessage(
      env,
      chatId,
      `This HWID already has a license valid until ${formatDate(existing.expires_at)}. ` +
        "Ask the super admin for an early renewal.",
    );
  }

  const updated = await takeLicense(env.DB, admin.user_id, days, now);
  if (!updated) {
    // The limits changed after they were read, for example by a simultaneous /gen.
    const current = await findByUserId(env.DB, admin.user_id);
    const reason = current ? blockedReason(current) : UNAUTHORIZED;
    return sendMessage(env, chatId, reason ?? "Your limits just changed. Please try again.");
  }

  let key;
  try {
    const footer = `\n\nLicenses left: ${licensesLeft(updated)} of ${updated.license_limit}`;
    key = await sendLicense(env, chatId, args[0], new Date(now + days * DAY_MS), days, footer);
  } catch (error) {
    await giveLicenseBack(env.DB, admin.user_id);
    throw error;
  }
  await recordLicense(env.DB, {
    hwid: args[0],
    licenseKey: key,
    expiresAt: now + days * DAY_MS,
    issuedBy: admin.user_id,
    issuedAt: now,
  });
  await sendMessage(env, chatId, `<code>${key}</code>`);
}

// Returns a whole number from 1 to max, or null.
function parseCount(text, max) {
  const value = /^\d+$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= max ? value : null;
}

async function handleSaveAdmin(env, chatId, command, args) {
  // The last three arguments are numbers. Everything before them is the phone, which may contain spaces.
  const phone = normalizePhone(args.slice(0, -3).join(""));
  const [limit, validDays, maxLicenseDays] = [1_000_000, 3650, 36500].map((max, i) =>
    parseCount(args.at(i - 3) ?? "", max),
  );
  if (!phone || !limit || !validDays || !maxLicenseDays) {
    return sendMessage(
      env,
      chatId,
      `Usage: ${command} &lt;PHONE&gt; &lt;COUNT&gt; &lt;VALID_DAYS&gt; &lt;MAX_LICENSE_DAYS&gt;\n` +
        `Example: ${command} +8801XXXXXXXXX 50 30 365\n\n${PHONE_HELP}\n` +
        "Limits: COUNT up to 1000000, VALID_DAYS up to 3650, MAX_LICENSE_DAYS up to 36500.",
    );
  }

  const values = { phone, limit, maxLicenseDays, expiresAt: Date.now() + validDays * DAY_MS };
  if (command === "/editadmin") {
    const admin = await editAdmin(env.DB, values);
    return sendMessage(
      env,
      chatId,
      admin ? `Admin updated.\n\n${describeAdmin(admin)}` : `+${phone} is not an admin. Use /addadmin.`,
    );
  }

  const admin = await addAdmin(env.DB, values);
  if (admin) {
    return sendMessage(
      env,
      chatId,
      `Admin added.\n\n${describeAdmin(admin)}\n\nAsk them to send /start to this bot and share their number.`,
    );
  }
  const exists = await findByPhone(env.DB, phone);
  await sendMessage(
    env,
    chatId,
    exists
      ? `+${phone} is already an admin. Use /editadmin to change the limits.`
      : `You already have ${MAX_ADMINS} admins. Remove one first with /removeadmin.`,
  );
}

async function handleSuperAdminCommand(env, chatId, command, args) {
  if (command === "/admins") {
    const admins = await listAdmins(env.DB);
    return sendMessage(env, chatId, admins.map(describeAdmin).join("\n\n") || "No admins yet. Use /addadmin.");
  }
  if (command === "/removeadmin") {
    const phone = normalizePhone(args.join(""));
    if (!phone) return sendMessage(env, chatId, `Usage: /removeadmin &lt;PHONE&gt;\n${PHONE_HELP}`);
    const removed = await removeAdmin(env.DB, phone);
    return sendMessage(env, chatId, removed ? `+${phone} removed.` : `+${phone} is not an admin.`);
  }
  await handleSaveAdmin(env, chatId, command, args);
}

async function handleStart(env, message, isSuperAdmin, admin) {
  const chatId = message.chat.id;
  if (isSuperAdmin) {
    return sendMessage(
      env,
      chatId,
      "Welcome to the License Generator Service!\n\n" +
        `${GEN_USAGE}\n\n` +
        "/addadmin &lt;PHONE&gt; &lt;COUNT&gt; &lt;VALID_DAYS&gt; &lt;MAX_LICENSE_DAYS&gt;\n" +
        "/editadmin &lt;PHONE&gt; &lt;COUNT&gt; &lt;VALID_DAYS&gt; &lt;MAX_LICENSE_DAYS&gt;\n" +
        "/removeadmin &lt;PHONE&gt;\n/admins",
    );
  }
  if (admin) {
    return sendMessage(
      env,
      chatId,
      `Welcome to the License Generator Service!\n\n${GEN_USAGE}\n\n${blockedReason(admin) ?? describeOwnAccess(admin)}`,
    );
  }
  // Telegram only allows the share button in private chats.
  if (message.chat.type !== "private") {
    return sendMessage(env, chatId, "Send /start to me in a private chat.");
  }
  await sendMessage(env, chatId, "If you were added as an admin, tap the button below to confirm your number.", {
    keyboard: [[{ text: "Share my number", request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  });
}

async function handleContact(env, message, admin) {
  const chatId = message.chat.id;
  // Anyone can forward another person's contact card, so only the sender's own card counts.
  if (message.contact.user_id !== message.from.id) {
    return sendMessage(env, chatId, "Please use the Share my number button to share your own number.");
  }
  if (admin) return sendMessage(env, chatId, "Your account is already linked. Send /start to see your limits.");

  const phone = normalizePhone(message.contact.phone_number);
  const linked = phone && (await linkAdmin(env.DB, phone, message.from.id));
  if (!linked) {
    return sendMessage(
      env,
      chatId,
      "This number is not registered, or it is linked to another account. Contact the super admin.",
    );
  }
  await sendMessage(
    env,
    chatId,
    `Your number is confirmed.\n\n${GEN_USAGE}\n\n${blockedReason(linked) ?? describeOwnAccess(linked)}`,
    { remove_keyboard: true },
  );
}

async function handleMessage(env, message) {
  if (!message.from) return;
  const chatId = message.chat.id;
  const isSuperAdmin = String(message.from.id) === env.ADMIN_USER_ID.trim();

  if (message.contact) {
    if (isSuperAdmin || message.chat.type !== "private") return;
    return handleContact(env, message, await findByUserId(env.DB, message.from.id));
  }
  if (!message.text) return;

  const [first, ...args] = message.text.trim().split(/\s+/);
  const command = first.split("@")[0].toLowerCase();

  if (SUPER_ADMIN_COMMANDS.includes(command)) {
    if (!isSuperAdmin) return sendMessage(env, chatId, UNAUTHORIZED);
    return handleSuperAdminCommand(env, chatId, command, args);
  }
  if (command !== "/start" && command !== "/gen") return;

  const admin = isSuperAdmin ? null : await findByUserId(env.DB, message.from.id);
  if (command === "/start") return handleStart(env, message, isSuperAdmin, admin);
  if (isSuperAdmin) return handleSuperAdminGen(env, chatId, args, message.from.id);
  if (admin) return handleAdminGen(env, chatId, admin, args);
  await sendMessage(env, chatId, UNAUTHORIZED);
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("Not found", { status: 404 });

    const missing = REQUIRED_CONFIG.filter((name) => !env[name]);
    if (missing.length > 0) {
      console.error(`Missing configuration: ${missing.join(", ")}`);
      return new Response("Not configured", { status: 500 });
    }

    // Only Telegram knows this value. Without the check, anyone could forge an admin message.
    if (request.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    try {
      const update = await request.json();
      if (update.message) await handleMessage(env, update.message);
    } catch (error) {
      // Still answer 200: an error status makes Telegram resend the same update repeatedly.
      console.error(error.message);
    }
    return new Response("OK");
  },
};
