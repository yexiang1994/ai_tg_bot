const https = require('https');
const http = require('http');
const { URL } = require('url');
const fs = require('fs');

const CHAT_ID = -1004466451496;
const PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || null;

function sendMsg(botToken, text, chatId = CHAT_ID) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ chat_id: chatId, text });
    
    let req;
    if (PROXY) {
      const proxyUrl = new URL(PROXY);
      const proxyReq = http.request({
        host: proxyUrl.hostname,
        port: proxyUrl.port,
        method: 'CONNECT',
        path: 'api.telegram.org:443',
      });
      
      proxyReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          reject(new Error('Proxy CONNECT failed: ' + res.statusCode));
          return;
        }
        
        req = https.request({
          hostname: 'api.telegram.org',
          path: `/bot${botToken}/sendMessage`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          socket: socket,
          agent: false,
        }, (res) => {
          let body = '';
          res.on('data', d => body += d);
          res.on('end', () => {
            try { resolve(JSON.parse(body)); }
            catch(e) { reject(e); }
          });
        });
        req.on('error', reject);
        req.write(data);
        req.end();
      });
      
      proxyReq.on('error', reject);
      proxyReq.end();
    } else {
      req = https.request({
        hostname: 'api.telegram.org',
        path: `/bot${botToken}/sendMessage`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      }, (res) => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          try { resolve(JSON.parse(body)); }
          catch(e) { reject(e); }
        });
      });
      req.on('error', reject);
      req.write(data);
      req.end();
    }
  });
}

async function main() {
  // First arg: bot name, second arg: message file path or inline text
  const bot = process.argv[2] || 'project';
  const msgFile = process.argv[3];
  const msgInline = process.argv.slice(4).join(' ');

  const tokens = {
    project: process.env.TELEGRAM_PROJECT_BOT_TOKEN,
    product: process.env.TELEGRAM_PRODUCT_BOT_TOKEN,
    frontend: process.env.TELEGRAM_FRONTEND_BOT_TOKEN,
    ptest: process.env.TELEGRAM_PTEST_BOT_TOKEN,
    robot_test: process.env.TELEGRAM_ROBOT_TEST_BOT_TOKEN,
  };

  const token = tokens[bot];
  if (!token) {
    console.error('Unknown bot:', bot, 'Available:', Object.keys(tokens));
    process.exit(1);
  }

  let text;
  if (msgFile && fs.existsSync(msgFile)) {
    text = fs.readFileSync(msgFile, 'utf8').trim();
  } else {
    text = msgInline || msgFile || '/progress';
  }

  console.log(`Sending via @${bot}: "${text.substring(0, 80)}${text.length > 80 ? '...' : ''}" (proxy: ${PROXY || 'none'})`);
  const r = await sendMsg(token, text);
  console.log('Result:', r.ok ? '✅' : '❌', r.description || '');
  if (r.ok) {
    console.log('Message ID:', r.result.message_id);
  }
}

main().catch(console.error);
