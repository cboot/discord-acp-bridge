// Diagnóstico ACP: vuelca TODOS los session/update (tipo + longitud + timestamp)
// y el total de texto agent_message_chunk recibido vs. lo que imprime el agente.
// Uso: node scripts/acp-dump.mjs ["prompt"]
import { DevinAgent } from '../src/devin-agent.js';
import { config } from '../src/config.js';

const promptText =
  process.argv[2] ||
  'Escribe una lista numerada del 1 al 40. Cada elemento debe tener una frase completa de al menos 25 palabras sobre seguridad informática. No uses herramientas, solo escribe el texto.';

let msgChars = 0;
let thoughtChars = 0;
const counts = {};
const t0 = Date.now();
const rel = () => ((Date.now() - t0) / 1000).toFixed(2);

const agent = new DevinAgent({
  exePath: config.devinExe,
  onUpdate: (p) => {
    const u = p?.update;
    if (!u) return;
    const kind = u.sessionUpdate || '?';
    counts[kind] = (counts[kind] || 0) + 1;
    const textLen = u.content?.text?.length ?? null;
    if (kind === 'agent_message_chunk') {
      msgChars += textLen ?? 0;
      console.log(`[${rel()}s] agent_message_chunk +${textLen} (total ${msgChars})`);
    } else if (kind === 'agent_thought_chunk') {
      thoughtChars += textLen ?? 0;
      if ((counts[kind] % 20) === 1) console.log(`[${rel()}s] thought_chunk +${textLen} (total ${thoughtChars})`);
    } else {
      console.log(`[${rel()}s] ${kind} len=${textLen} ${u.title ? 'title=' + String(u.title).slice(0, 60) : ''}`);
    }
  },
  onPermission: () => Promise.resolve({ outcome: { outcome: 'cancelled' } }),
  onExit: (code) => console.log('[agent exit]', code),
});

try {
  await agent.ensure();
  const res = await agent.newSession(config.defaultCwd);
  console.log('[dump] sessionId:', res.sessionId);
  console.log('[dump] prompt:', promptText.slice(0, 80) + '…');
  const out = await agent.prompt(res.sessionId, [{ type: 'text', text: promptText }]);
  console.log('\n[dump] stopReason:', out.stopReason);
  console.log('[dump] TOTAL agent_message_chunk chars:', msgChars);
  console.log('[dump] TOTAL agent_thought_chunk chars:', thoughtChars);
  console.log('[dump] counts por tipo:', JSON.stringify(counts));
} catch (e) {
  console.error('[dump] ERROR:', e);
  process.exitCode = 1;
} finally {
  agent.kill();
}
