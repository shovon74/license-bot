# License bot on Cloudflare Workers

Generates licenses with `/gen <HWID> [<DAYS>]`, like `telegram_license_bot.py`, but served through a Telegram webhook. It also supports extra admins with limits. Dates use UTC.

## Admins

You are the super admin: the Telegram ID in `ADMIN_USER_ID`. You have no limits, and only you can use these commands:

| Command | Effect |
|---|---|
| `/addadmin <PHONE> <COUNT> <VALID_DAYS> <MAX_LICENSE_DAYS>` | Add an admin (10 at most) |
| `/editadmin <PHONE> <COUNT> <VALID_DAYS> <MAX_LICENSE_DAYS>` | Replace the limits. Keeps the used count and restarts validity from now |
| `/removeadmin <PHONE>` | End access at once. Licenses already issued stay valid |
| `/admins` | List admins and usage |

`/addadmin +8801XXXXXXXXX 50 30 365` allows 50 licenses in total within the next 30 days, each lasting at most 365 days. `COUNT` is the total, not an amount to add.

After you add someone, they send `/start` to the bot in a private chat and tap **Share my number**. Then they can use `/gen`.

# Setup

Run everything from this `worker` folder in PowerShell.

## 1. Test (needs Node and Python)

```powershell
npm test
```

## 2. Log in, create the database and deploy

```powershell
npx wrangler login
npx wrangler d1 create license-bot
```

Copy the printed `database_id` into `wrangler.toml`. Keep the binding name `DB`. Then:

```powershell
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

Note the `https://license-bot.<your-subdomain>.workers.dev` URL it prints.

## 3. Set the secrets

Each command prompts for the value. Never put these values in a file that git tracks.

```powershell
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ADMIN_USER_ID
npx wrangler secret put SIGNING_KEY
npx wrangler secret put WEBHOOK_SECRET
```

- `SIGNING_KEY` must equal the key used by the app that verifies licenses.
- `WEBHOOK_SECRET` is a new random value. Generate one with:

```powershell
[guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N")
```

## 4. Connect Telegram

Stop any running copy of `telegram_license_bot.py` first. Polling does not work while a webhook is set.

```powershell
$token = Read-Host "Bot token"
$secret = Read-Host "Webhook secret"
$url = Read-Host "Worker URL"
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/setWebhook" -Body @{ url = $url; secret_token = $secret; allowed_updates = '["message"]' }
```

Send `/start` to the bot to check it. If it stays silent, run `npx wrangler tail` and send it again.

## Going back to polling

Starting `telegram_license_bot.py` removes the webhook. That bot does not know about admins: only `ADMIN_USER_ID` can use it. To use the Worker again, repeat step 4.
