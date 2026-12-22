// =============================================================================
// KulaLend OS v2.1 — Free Multi-Tenant Bank Deposit Alert Parser (Google Apps Script)
// Runs every 1-5 minutes on your Gmail inbox at R0 cost.
// Supports FNB, Capitec, Standard Bank, Nedbank, Absa, and TymeBank email alerts.
// =============================================================================
const SUPABASE_PROJECT_URL = 'https://amfwfzaxrfogitfreahb.supabase.co';
const WEBHOOK_PATH = '/functions/v1/bank-alert';
const WEBHOOK_SECRET = 'REPLACE_WITH_YOUR_SECRET';
// Optional: Paste your Project Join Code (e.g. 'KL-8F3A12') so deposits without a code in the bank ref route here automatically
const DEFAULT_PROJECT_CODE = '';

function checkBankAlerts() {
  const query = 'is:unread (from:fnb.co.za OR from:capitecbank.co.za OR from:standardbank.co.za OR from:nedbank.co.za OR from:absa.co.za OR from:tymebank.co.za) ("paid" OR "received" OR "deposit" OR "credited")';
  const threads = GmailApp.search(query, 0, 20);
  threads.forEach(thread => {
    thread.getMessages().forEach(msg => {
      if (!msg.isUnread()) return;
      const body = msg.getPlainBody() || '';
      const amtMatch = body.match(/R\s*([0-9][0-9,\s]*(?:\.[0-9]{1,2})?)/i);
      if (!amtMatch) return;
      const amountCents = Math.round(parseFloat(amtMatch[1].replace(/[,\s]/g, '')) * 100);
      const payload = {
        external_id: msg.getId(),
        received_at: msg.getDate().toISOString(),
        sender: msg.getFrom(),
        amount_cents: amountCents,
        raw_text: body.slice(0, 500),
        project_code: DEFAULT_PROJECT_CODE
      };
      const res = UrlFetchApp.fetch(SUPABASE_PROJECT_URL + WEBHOOK_PATH, {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-kulalend-secret': WEBHOOK_SECRET },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });
      if (res.getResponseCode() === 200) msg.markRead();
    });
  });
}
