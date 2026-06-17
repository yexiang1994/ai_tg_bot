const fetch = require('node-fetch');
const { HttpsProxyAgent } = require('https-proxy-agent');

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

console.log("Proxy:", proxyUrl, "Agent:", !!agent);

async function test() {
  // Test getMe
  console.log("Testing getMe...");
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { agent, timeout: 10000 });
    const data = await res.json();
    console.log("getMe result:", data.ok ? "✅" : "❌", data.result?.username);
  } catch(e) {
    console.error("getMe error:", e.message);
  }

  // Test getUpdates (short timeout)
  console.log("Testing getUpdates (timeout=2)...");
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      agent,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeout: 2, limit: 1 }),
      timeout: 15000,
    });
    const data = await res.json();
    console.log("getUpdates result:", data.ok ? "✅" : "❌", "count:", data.result?.length);
  } catch(e) {
    console.error("getUpdates error:", e.message);
  }

  // Test getUpdates with long timeout (simulating long-polling)
  console.log("Testing getUpdates (timeout=10, long-polling)...");
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
      agent,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeout: 10, limit: 1 }),
      timeout: 30000,
    });
    const data = await res.json();
    console.log("getUpdates long-poll result:", data.ok ? "✅" : "❌", "count:", data.result?.length);
  } catch(e) {
    console.error("getUpdates long-poll error:", e.message);
  }

  process.exit(0);
}

test();
