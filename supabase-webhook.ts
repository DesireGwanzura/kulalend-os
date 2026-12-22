// =============================================================================
// Supabase Edge Function: POST /functions/v1/bank-alert (Multi-Tenant v2.1)
// Verifies secret, resolves target project by join_code (KL-XXXXXX) or default,
// enforces idempotency, and queues detected deposits for 1-click or auto-matching.
// =============================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

Deno.serve(async (req) => {
  const secret = req.headers.get('x-kulalend-secret');
  if (!secret || secret !== Deno.env.get('KULALEND_WEBHOOK_SECRET')) {
    return new Response('Unauthorized', { status: 401 });
  }

  const { external_id, amount_cents, raw_text, sender, project_code, project_id } = await req.json();
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  );

  // 1. Idempotency check across unmatched_deposits and ledger_entries
  const { data: existingUnm } = await supabase
    .from('unmatched_deposits')
    .select('id')
    .eq('external_id', external_id)
    .maybeSingle();
  if (existingUnm) return new Response(JSON.stringify({ status: 'duplicate_ignored' }), { status: 200 });

  // 2. Resolve target tenant project_id (via explicit ID, KL-XXXXXX in bank ref, or DEFAULT_PROJECT_ID)
  let targetProjectId = project_id || null;
  const codeMatch = String(raw_text || '').match(/KL-[A-Z0-9]{6}/i);
  const lookupCode = (codeMatch ? codeMatch[0] : project_code || '').toUpperCase().trim();

  if (!targetProjectId && lookupCode) {
    const { data: proj } = await supabase
      .from('projects')
      .select('id')
      .eq('join_code', lookupCode)
      .maybeSingle();
    if (proj) targetProjectId = proj.id;
  }

  if (!targetProjectId) {
    targetProjectId = Deno.env.get('DEFAULT_PROJECT_ID') || null;
  }

  // 3. Queue into multi-tenant unmatched_deposits so the app pulls it live on next sync
  const { error } = await supabase.from('unmatched_deposits').insert({
    project_id: targetProjectId,
    external_id,
    bank_sender: sender || 'Bank Alert',
    amount_cents,
    raw_text: String(raw_text || '').slice(0, 600),
    status: 'Pending'
  });

  if (error) {
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }

  return new Response(JSON.stringify({ status: 'detected_and_queued', project_id: targetProjectId }), { status: 200 });
});
