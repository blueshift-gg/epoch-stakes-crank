// Stands in for the Telegram Bot API in the e2e test: appends each sendMessage body to $1 as a JSON line.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const [out, port] = process.argv.slice(2);
createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    appendFileSync(out, JSON.stringify({ path: req.url, ...JSON.parse(body || '{}') }) + '\n');
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
}).listen(Number(port), '127.0.0.1');
