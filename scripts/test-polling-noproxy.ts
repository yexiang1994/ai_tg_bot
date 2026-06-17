import { Telegraf } from "telegraf";

const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN!;

// Force delete any webhook first
const bot = new Telegraf(token, {
  handlerTimeout: 30000,
  // NO proxy agent
});

bot.on("message", (ctx) => {
  console.log("GOT MESSAGE:", ctx.message?.text?.substring(0, 80));
});

// Delete webhook first
bot.telegram.deleteWebhook({ drop_pending_updates: false }).then(() => {
  console.log("Webhook deleted");
  return bot.launch();
}).then(() => {
  console.log("Bot launched (no proxy)! Waiting for messages...");
}).catch(err => {
  console.error("Error:", err.message || err);
});

setTimeout(() => {
  console.log("15s timeout reached, stopping");
  bot.stop();
  process.exit(0);
}, 15000);

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});
