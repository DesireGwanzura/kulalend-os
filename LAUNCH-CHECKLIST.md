# KulaLend OS v1.0 — 10-Minute Go-Live Checklist

Everything is pre-built in this folder. Follow these 4 steps to go live:

## Step 1: Create Your Free Supabase Backend (3 mins)
1. Go to https://supabase.com and create a free project (choose closest region, e.g. EU/Frankfurt or Cape Town if available).
2. Open **SQL Editor → New Query**, paste the full contents of `supabase-schema.sql`, and click **Run**.
3. Go to **Project Settings → API** and copy your **Project URL** and **anon public key**.

## Step 2: Paste Keys into `config.js` (1 min)
1. Open `config.js` in this folder.
2. Paste your `SUPABASE_URL` and `SUPABASE_ANON_KEY` inside the quotes and save.

## Step 3: Deploy Live HTTPS App & Install on Phone (2 mins)
1. Go to https://app.netlify.com/drop (or push this folder to GitHub + connect Netlify/Vercel).
2. Drag and drop this entire folder onto Netlify Drop.
3. Open your live `https://...netlify.app` link on your phone and tap **Add to Home Screen** (Android Chrome / iOS Safari).

## Step 4: Turn On Free Auto-Deposits (Optional, 4 mins)
1. Deploy `supabase-webhook.ts` as a Supabase Edge Function named `bank-alert` and set `KULALEND_WEBHOOK_SECRET`.
2. Go to https://script.google.com, paste `gmail-bank-parser.gs`, insert your Edge Function URL + secret, and add a **Time-driven trigger (Every 1 minute)** for `checkBankAlerts`.
3. Enable email deposit alerts in your FNB / Capitec / Standard Bank / Nedbank banking app.
