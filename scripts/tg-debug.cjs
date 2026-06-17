const https = require('https');
const http = require('http');
const { URL } = require('url');
const PROXY = process.env.HTTPS_PROXY;

function tgPost(token, method, body) {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(PROXY);
    const proxyReq = http.request({
      host: proxyUrl.hostname, port: proxyUrl.port,
      method: 'CONNECT', path: 'api.telegram.org:443',
    });
    proxyReq.on('connect', (res, socket) => {
      const data = body ? JSON.stringify(body) : '';
      const req = https.request({
        hostname: 'api.telegram.org',
        path: '/bot' + token + '/' + method,
        method: 'POST',
        headers: body ? {'Content-Type': 'application/json'} : {},
        socket, agent: false,
      }, (res) => {
        let b = '';
        res.on('data', d => b += d);
        res.on('end', () => resolve(JSON.parse(b)));
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
    proxyReq.on('error', reject);
    proxyReq.end();
  });
}

async function main() {
  const action = process.argv[2] || 'ping';
  const token = process.env.TELEGRAM_PROJECT_BOT_TOKEN;
  
  if (action === 'ping') {
    // Send a message and check if it gets picked up
    const sendResult = await tgPost(token, 'sendMessage', { 
      chat_id: -1004466451496, 
      text: 'PING ' + Date.now()
    });
    console.log('Send:', sendResult.ok ? '✅' : '❌', 'msg_id:', sendResult.result?.message_id);
  }

  if (action === 'check') {
    const updates = await tgPost(token, 'getUpdates', { limit: 10, timeout: 0 });
    console.log('Pending updates:', updates.result?.length || 0);
    if (updates.result?.length > 0) {
      updates.result.forEach(u => console.log('  uid:', u.update_id, 'from_bot:', u.message?.from?.is_bot, 'text:', (u.message?.text||'').substring(0,50)));
    }
  }

  if (action === 'webhook') {
    const info = await tgPost(token, 'getWebhookInfo', {});
    console.log('Webhook:', JSON.stringify(info.result, null, 2));
  }

  if (action === 'delete-webhook') {
    const result = await tgPost(token, 'deleteWebhook', { drop_pending_updates: false });
    console.log('Delete webhook:', result.ok ? '✅' : '❌', result.description);
  }
}

main().catch(console.error);
