// Local development server: serves web/ and routes /api/* to the same router the Lambda uses.
// Usage: npm run dev   (reads .env; stores data in .data/db.json)

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(root, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trimStart().startsWith('#')) process.env[m[1]] ??= m[2].replace(/^['"]|['"]$/g, '');
  }
}
process.env.SECURE_COOKIES ??= 'false';
process.env.DATA_FILE ??= path.join(root, '.data', 'db.json');

const { route } = await import('./api/src/router.mjs');
const { getConfig } = await import('./api/src/config.mjs');
const { getDb } = await import('./api/src/db.mjs');
const config = await getConfig();
const db = await getDb();
const { sweep } = await import('./api/src/connection.mjs');
// Same auto-disconnect sweep the scheduled Lambda runs in AWS.
setInterval(() => sweep(db, config).catch((e) => console.error('sweep failed', e)), 60_000).unref();

const PORT = Number(process.env.PORT || 3000);
const WEB = path.join(root, 'web');
const RECAP = path.join(root, 'recap', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      const out = await route({
        method: req.method, path: url.pathname, query: url.searchParams,
        headers: req.headers, cookies: parseCookies(req.headers.cookie), body,
      }, { config, db });
      if (out.cookies?.length) res.setHeader('set-cookie', out.cookies);
      res.writeHead(out.status, out.headers).end(out.body);
      return;
    }
    // /recap/* mirrors what deploy-web.sh uploads: recap/web/ plus the hosted config.
    if (url.pathname === '/recap') { res.writeHead(301, { location: '/recap/' }).end(); return; }
    let base = WEB, rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    if (url.pathname.startsWith('/recap/')) {
      base = RECAP;
      rel = rel.slice('recap/'.length) || 'index.html';
      if (rel === 'config.json') { base = path.join(root, 'recap'); rel = 'hosted-config.json'; }
    }
    const file = path.resolve(base, rel);
    if (!file.startsWith(base + path.sep) || !existsSync(file)) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(await readFile(file));
  } catch (e) {
    console.error(e);
    res.writeHead(500).end('Server error');
  }
});

server.listen(PORT, () => console.log(`snipeKOM dev server: http://localhost:${PORT}`));
