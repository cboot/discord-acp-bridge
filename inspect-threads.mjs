import { Client, GatewayIntentBits } from 'discord.js';
import { config } from './src/config.js';
const c = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
c.once('ready', async () => {
  const ch = await c.channels.fetch(config.channelId || '1574185616697200840');
  const threads = await ch.threads.fetchActive().catch(() => null);
  const archived = await c.channels.cache.get(ch.guildId)?.threads?.fetchArchived?.({ type: 'public' }).catch(() => null);
  const all = [...(threads?.threads.values() ?? []), ...(archived?.threads.values() ?? [])];
  console.log(`hilos encontrados: ${all.length}`);
  for (const t of all.slice(0, 10)) {
    console.log(`\n=== THREAD ${t.name} (${t.id}) parent=${t.parentId} archived=${t.archived} ===`);
    const msgs = await t.messages.fetch({ limit: 50 }).catch(e => { console.log('  fetch error', e.message); return null; });
    if (!msgs) continue;
    for (const m of [...msgs.values()].sort((a,b)=>a.createdTimestamp-b.createdTimestamp)) {
      const who = m.author.bot ? `[BOT ${m.author.username}]` : `[${m.author.username}]`;
      const txt = (m.content||'').replace(/\n/g,'\n');
      console.log(`  ${new Date(m.createdTimestamp).toISOString().slice(11,19)} ${who} (${m.content?.length??0}ch): ${txt.slice(0,180)}`);
    }
  }
  process.exit(0);
});
await c.login(config.discordToken);
