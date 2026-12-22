// =============================================================================
// KulaLend OS — Free Bank Deposit Alert Parser (Google Apps Script)
// Runs every 1-5 minutes on your Gmail inbox at R0 cost.
// Supports FNB, Capitec, Standard Bank, Nedbank, and Absa email alerts.
// =============================================================================
const WEBHOOK_URL = 'https://YOUR-PROJECT.supabase.co/functions/v1/bank-alert';
const WEBHOOK_SECRET = 'REPLACE_WITH_YOUR_SECRET';

function checkBankAlerts() {
  const query = 'is:unread (from:fnb.co.za OR from:capitecbank.co.za OR from:standardbank.co.za OR from:nedbank.co.za OR from:absa.co.za) ("paid" OR "received" OR "deposit")';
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
        raw_text: body.slice(0, 500)
      };
      const res = UrlFetchApp.fetch(WEBHOOK_URL, {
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
