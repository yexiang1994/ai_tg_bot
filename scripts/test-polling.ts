import HttpsProxyAgent from "https-proxy-agent";
import { Telegraf } from "telegraf";

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN!;
const proxyUrl = process.env.HTTPS_PROXY;
const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

console.log("Proxy:", proxyUrl);
console.log("Agent:", agent ? "created" : "none");

const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  telegram: { agent },
});

bot.on("message", (ctx) => {
  console.log("GOT MESSAGE:", ctx.message?.text?.substring(0, 80));
});

console.log("Launching bot...");
bot.launch().then(() => {
  console.log("Bot launched! Waiting for messages...");
}).catch(err => {
  console.error("Launch error:", err);
});

setTimeout(() => {
  console.log("20s timeout reached, stopping");
  bot.stop();
  process.exit(0);
}, 20000);

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});
