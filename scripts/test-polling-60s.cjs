const { Telegraf } = require('telegraf');
const { HttpsProxyAgent } = require('https-proxy-agent');

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  ...(agent ? { telegram: { agent } } : {}),
});

console.log("Launching bot...");

bot.on("message", (ctx) => {
  console.log("🎯 GOT MESSAGE:", ctx.message?.text?.substring(0, 80), "from:", ctx.message?.from?.username, "is_bot:", ctx.message?.from?.is_bot);
});

bot.catch((err) => {
  console.error("Bot error:", err.message);
});

bot.launch().then(() => {
  console.log("🚀 Bot launched (promise resolved)");
}).catch(err => {
  console.error("Launch failed:", err.message);
  process.exit(1);
});

// Give it time to start polling
setTimeout(() => {
  console.log("⏰ 5s passed, polling should be active now");
}, 5000);

setTimeout(() => {
  console.log("⏰ 60s timeout, stopping");
  bot.stop("timeout");
  process.exit(0);
}, 60000);
