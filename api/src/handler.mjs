// AWS Lambda entry point (Function URL, payload format 2.0).

import { route } from './router.mjs';
import { getConfig } from './config.mjs';
import { getDb } from './db.mjs';
import { sweep } from './connection.mjs';

function parseCookies(list = []) {
  const out = {};
  for (const c of list) {
    const i = c.indexOf('=');
    if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim());
  }
  return out;
}

export async function handler(event) {
  const [config, db] = await Promise.all([getConfig(), getDb()]);
  if (event.source === 'aws.events' || event['detail-type'] === 'Scheduled Event') {
    const done = await sweep(db, config);
    return { disconnected: done.length };
  }
  const req = {
    method: event.requestContext?.http?.method ?? 'GET',
    path: event.rawPath ?? '/',
    query: new URLSearchParams(event.rawQueryString ?? ''),
    headers: event.headers ?? {},
    cookies: parseCookies(event.cookies),
    body: event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '',
  };
  const res = await route(req, { config, db });
  return { statusCode: res.status, headers: res.headers, cookies: res.cookies, body: res.body };
}
