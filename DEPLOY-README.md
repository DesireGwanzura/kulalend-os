# KulaLend OS — 5-Minute Client Deployment & Mobile Install Guide

## 1. Deploy Live Web App + Mobile PWA (Netlify / Vercel)
1. Drag and drop this folder onto **Netlify Drop** (https://app.netlify.com/drop) or push to GitHub and connect to **Vercel / Netlify**.
2. Open your live HTTPS URL on any Android or iPhone browser:
   - **Android (Chrome):** Tap Menu (⋮) → **Install App / Add to Home Screen**.
   - **iPhone (Safari):** Tap Share → **Add to Home Screen**.
   KulaLend OS now launches full-screen like a native mobile app with offline caching.

## 2. Connect Production Cloud Database (Supabase)
1. Create a free project at https://supabase.com.
2. Open **SQL Editor** and run `supabase-schema.sql` to create the multi-tenant integer-cent tables and Row-Level Security.
3. Create a private Storage bucket named `kulalend-docs` for encrypted FICA IDs and Proof-of-Payment (POP) uploads.

## 3. Packaging as Native Android (.apk) or Windows Desktop (.exe)
Once deployed to your live HTTPS URL:
- **Android `.apk`:** Paste your live URL into **PWABuilder** (https://www.pwabuilder.com) or wrap with **Capacitor** (`npx cap add android`).
- **Windows `.exe`:** Wrap the deployed URL or `index.html` using **Tauri** or **Electron** (`electron-builder --win`).
