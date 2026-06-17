const { Telegraf } = require('telegraf');
const { HttpsProxyAgent } = require('https-proxy-agent');

// Use PRODUCT bot - it was the bot that successfully received messages before
const token = process.env.TELEGRAM_PRODUCT_BOT_TOKEN;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

console.log("Using PRODUCT bot, proxy:", !!agent);

const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  ...(agent ? { telegram: { agent } } : {}),
});

bot.on("message", (ctx) => {
  console.log("📥 MSG:", ctx.message?.text?.substring(0, 80), "from_bot:", ctx.message?.from?.is_bot);
});

bot.launch().then(() => {
  console.log("🚀 launched");
}).catch(err => {
  console.error("Launch failed:", err.message);
  process.exit(1);
});

setTimeout(() => { console.log("60s timeout"); bot.stop("timeout"); process.exit(0); }, 60000);
