// Lista hilos (activos + archivados) de los canales vigilados por el bot.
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

const guilds = await api('/users/@me/guilds');
for (const g of guilds) {
  console.log(`GUILD ${g.name} (${g.id})`);
  const channels = await api(`/guilds/${g.id}/channels`);
  for (const ch of channels.filter((c) => c.type === 0)) {
    const active = await api(`/channels/${ch.id}/threads/active`).catch(() => ({ threads: [] }));
    const archived = await api(`/channels/${ch.id}/threads/archived/public?limit=100`).catch(() => ({ threads: [] }));
    const all = [...(active.threads || []), ...(archived.threads || [])];
    if (!all.length) continue;
    console.log(`  #${ch.name} (${ch.id}): ${all.length} hilos`);
    for (const t of all) {
      console.log(`    ${t.id} | ${t.name} | created=${t.thread_metadata?.create_timestamp || ''} | archived=${!!t.thread_metadata?.archived}`);
    }
  }
}
