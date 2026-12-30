// Busca mensajes de error recientes (⚠️ / Error / falló) en los hilos del bot.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.loadEnvFile(path.join(root, '.env'));
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const API = 'https://discord.com/api/v10';

async function api(p) {
  const r = await fetch(API + p, { headers: { Authorization: `Bot ${TOKEN}` } });
  if (!r.ok) throw new Error(`${p} -> HTTP ${r.status}`);
  return r.json();
}

const SINCE = Date.now() - 3 * 24 * 3600 * 1000; // últimos 3 días
const hits = [];

const guilds = await api('/users/@me/guilds');
for (const g of guilds) {
  const active = await api(`/guilds/${g.id}/threads/active`);
  const threads = [...(active.threads || [])];
  // archived públicos
  try {
    const arch = await api(`/channels/${g.id}/threads/archived/public?limit=100`);
    threads.push(...(arch.threads || []));
  } catch {}
  for (const t of threads) {
    let msgs;
    try {
      msgs = await api(`/channels/${t.id}/messages?limit=100`);
    } catch (e) {
      console.log(`  (sin acceso a ${t.name}: ${e.message})`);
      continue;
    }
    for (const m of msgs) {
      if (m.timestamp && new Date(m.timestamp).getTime() < SINCE) continue;
      const c = m.content || '';
      if (/⚠️|❌|error|falló|fallo|failed/i.test(c)) {
        hits.push({
          guild: g.name,
          thread: t.name,
          threadId: t.id,
          ts: m.timestamp,
          author: m.author?.username,
          bot: m.author?.bot,
          content: c.slice(0, 500),
        });
      }
    }
  }
}

hits.sort((a, b) => a.ts.localeCompare(b.ts));
for (const h of hits) {
  console.log(`\n[${h.ts}] guild=${h.guild} hilo="${h.thread}" (${h.threadId}) ${h.bot ? 'BOT' : h.author}`);
  console.log(h.content);
}
console.log(`\n--- ${hits.length} mensajes con pinta de error en 3 días ---`);
