const fetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');

const token = process.env.TELEGRAM_PRODUCT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

async function main() {
  // 1. Delete webhook
  console.log("Step 1: Delete webhook");
  const delRes = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { agent, method: 'POST' });
  const delData = await delRes.json();
  console.log("  Result:", delData.ok ? "✅" : "❌");

  // 2. Drop ALL pending updates
  console.log("Step 2: Drop pending updates");
  const dropRes = await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { 
    agent, method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drop_pending_updates: true }),
  });
  const dropData = await dropRes.json();
  console.log("  Result:", dropData.ok ? "✅" : "❌");

  // 3. Wait for message to be sent externally
  console.log("Step 3: Waiting 10 seconds, please send a message now...");
  await new Promise(r => setTimeout(r, 10000));
  
  // 4. Call getUpdates
  console.log("Step 4: Call getUpdates (timeout=30)");
  const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    agent,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout: 30, limit: 5 }),
  });
  const data = await res.json();
  console.log("  Result:", data.ok ? "✅" : "❌", "count:", data.result?.length);
  if (data.result?.length > 0) {
    data.result.forEach(u => {
      console.log("  uid:", u.update_id, "text:", u.message?.text?.substring(0, 50), "from_bot:", u.message?.from?.is_bot);
    });
  } else {
    console.log("  No updates received in 30 seconds!");
  }

  process.exit(0);
}

main().catch(console.error);
