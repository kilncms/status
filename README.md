# Kiln status

The page at **https://status.kilncms.com** says whether the public parts of [Kiln](https://kilncms.com) are answering.

It is run from GitHub on purpose: Kiln itself runs on Cloudflare, and a watch that lives on the same servers goes down with them.

## How it works

- `checks.json` lists the parts: the website, the dashboard, the editing and sign-in service, and the demo.
- Every 5 minutes the workflow in `.github/workflows/check.yml` runs `scripts/check.mjs`, which asks each part. A part counts as down only after two failed tries about 20 seconds apart. GitHub starts scheduled runs late when it is busy, so 5 minutes is the aim; the page shows when the last check really ran.
- When something changes, the workflow commits `status.json` (how things stand) and `history.json` (past incidents) and publishes the page again. Nothing is committed when nothing changed, apart from one stamp a week that keeps GitHub from switching the schedule off.
- When a part goes down an issue titled `Down: <name>` is opened here. When it answers again the issue gets a comment and closes.

Customers' own sites are never listed here.

## Changing what is watched

Edit `checks.json`. Each entry has an `id` (never reused), a `name` and `where` (shown on the page), a `url`, and either `contains` (text the page must hold) or `health: true` (the answer must be the service's health report saying ok).

## Trying the alarm

Add a check whose `url` answers 404, push, and an issue opens within a minute or two. Point it at an address that answers, push, and the issue closes. Then take the check out and remove its entry from `history.json`.

## Running it by hand

```bash
STATUS_DRY_RUN=1 node scripts/check.mjs   # asks and prints; writes nothing, opens nothing
```
