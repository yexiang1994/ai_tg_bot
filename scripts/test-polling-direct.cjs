// Test Telegraf+proxy directly with the exact same config as the orchestrator
const { Telegraf } = require('telegraf');
const { HttpsProxyAgent } = require('https-proxy-agent');

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

console.log("Token prefix:", token?.substring(0, 5));
console.log("Proxy URL:", proxyUrl);
console.log("Agent:", agent ? "created" : "none");

const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  ...(agent ? { telegram: { agent } } : {}),
});

console.log("Bot options.agent:", bot.telegram?.options?.agent?.constructor?.name || "none");

bot.on("message", (ctx) => {
  console.log("GOT MESSAGE:", ctx.message?.text?.substring(0, 80));
});

bot.catch((err) => {
  console.error("Bot error:", err.message);
});

console.log("Launching...");
bot.launch().then(() => {
  console.log("LAUNCHED SUCCESSFULLY! Waiting for messages...");
}).catch(err => {
  console.error("Launch failed:", err.message);
  process.exit(1);
});

setTimeout(() => {
  console.log("30s timeout, stopping");
  bot.stop("timeout");
  process.exit(0);
}, 30000);
