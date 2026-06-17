const fetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');

const token = process.env.TELEGRAM_PRODUCT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

async function main() {
  // Step 1: Delete webhook to ensure polling works
  console.log("Deleting webhook...");
  const delRes = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { agent, method: 'POST' });
  const delData = await delRes.json();
  console.log("Delete webhook:", delData.ok ? "✅" : "❌", delData.description);

  // Step 2: Call getUpdates with offset=0 to see all pending
  console.log("Calling getUpdates (timeout=5)...");
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    agent,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout: 5, limit: 5, offset: 0 }),
  });
  const data = await res.json();
  console.log("getUpdates result:", data.ok ? "✅" : "❌", "count:", data.result?.length);
  if (data.result?.length > 0) {
    data.result.forEach(u => {
      console.log("  uid:", u.update_id, "text:", u.message?.text?.substring(0, 50), "from_bot:", u.message?.from?.is_bot);
    });
    // Confirm all updates
    const lastId = data.result[data.result.length - 1].update_id;
    console.log("Confirming up to offset:", lastId + 1);
    await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      agent, method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ offset: lastId + 1, timeout: 0 }),
    });
  }

  process.exit(0);
}

main().catch(console.error);
