// Muestra los últimos mensajes de hilos concretos del bot.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.loadEnvFile(path.join(root, '.env'));
const TOKEN = process.env.DISCORD_BOT_TOKEN;
const API = 'https://discord.com/api/v10';

const threadIds = process.argv.slice(2);
if (!threadIds.length) {
  console.log('uso: node thread-tail.mjs <threadId> [threadId...]');
  process.exit(1);
}

async function api(p) {
  const r = await fetch(API + p, { headers: { Authorization: `Bot ${TOKEN}` } });
  if (!r.ok) throw new Error(`${p} -> HTTP ${r.status}`);
  return r.json();
}

for (const id of threadIds) {
  const t = await api(`/channels/${id}`).catch((e) => ({ name: `?(${e.message})` }));
  console.log(`\n===== ${t.name} (${id}) =====`);
  const msgs = await api(`/channels/${id}/messages?limit=15`).catch((e) => {
    console.log('  fetch error:', e.message);
    return [];
  });
  for (const m of [...msgs].reverse()) {
    const who = m.author?.bot ? `[BOT]` : `[${m.author?.username}]`;
    const c = (m.content || '').replace(/\n/g, ' ⏎ ');
    console.log(`  ${m.timestamp.slice(0, 19)} ${who} ${c.slice(0, 220)}`);
  }
}
