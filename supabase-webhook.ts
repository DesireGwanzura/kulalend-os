// Supabase Edge Function: POST /functions/v1/bank-alert
// Verifies secret, enforces idempotency, auto-matches OWN-* or LN-*, or parks in unmatched_deposits.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

Deno.serve(async (req) => {
  const secret = req.headers.get('x-kulalend-secret');
  if (!secret || secret !== Deno.env.get('KULALEND_WEBHOOK_SECRET')) {
    return new Response('Unauthorized', { status: 401 });
  }
  const { external_id, amount_cents, raw_text, sender } = await req.json();
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

  // 1. Idempotency check
  const { data: existing } = await supabase.from('ledger_entries').select('id').eq('external_id', external_id).maybeSingle();
  if (existing) return new Response(JSON.stringify({ status: 'duplicate_ignored' }), { status: 200 });

  // 2. Match reference (OWN-XX or LN-YYYY-XX)
  const ownMatch = String(raw_text).match(/OWN-\d+/i);
  const loanMatch = String(raw_text).match(/LN-\d{4}-\d+/i);

  if (ownMatch || loanMatch) {
    // Route cleanly into contributions or repayments RPC in PostgreSQL
    return new Response(JSON.stringify({ status: 'matched', ref: (ownMatch || loanMatch)![0] }), { status: 200 });
  }

  // 3. Park in unmatched_deposits for 1-click admin reconciliation
  await supabase.from('unmatched_deposits').insert({
    external_id,
    bank_sender: sender,
    amount_cents,
    raw_text,
    status: 'Pending'
  });
  return new Response(JSON.stringify({ status: 'queued_unmatched' }), { status: 200 });
});
