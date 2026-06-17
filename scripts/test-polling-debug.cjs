const { Telegraf } = require('telegraf');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Enable debug
require('debug').enable('telegraf:*');

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  ...(agent ? { telegram: { agent } } : {}),
});

bot.on("message", (ctx) => {
  console.log("GOT MESSAGE:", ctx.message?.text?.substring(0, 80));
});

bot.catch((err) => {
  console.error("Bot error:", err.message);
});

console.log("Launching...");
bot.launch().then(() => {
  console.log("LAUNCHED!");
}).catch(err => {
  console.error("Launch failed:", err.message);
  process.exit(1);
});

setTimeout(() => {
  console.log("15s timeout");
  bot.stop("timeout");
  process.exit(0);
}, 15000);
