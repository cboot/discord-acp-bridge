// Smoke test del pipeline ACP sin Discord: crea una sesion y manda un prompt.
// Uso: node scripts/acp-smoke.mjs ["prompt"]
import { DevinAgent } from '../src/devin-agent.js';
import { config } from '../src/config.js';

const promptText = process.argv[2] || 'Responde únicamente con la palabra: FUNCIONA';

const agent = new DevinAgent({
  exePath: config.devinExe,
  onUpdate: (p) => {
    const u = p?.update;
    if (!u) return;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      process.stdout.write(u.content.text);
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      console.log(`\n[tool] ${u.kind ?? ''} ${u.title ?? ''} -> ${u.status ?? ''}`);
    } else if (u.sessionUpdate === 'plan') {
      console.log('\n[plan]', JSON.stringify(u.entries ?? []));
    }
  },
  onPermission: (params) => {
    console.log('\n[PERMISSION REQUEST]', JSON.stringify(params.toolCall?.title ?? params, null, 2).slice(0, 500));
    // Auto-rechazar en smoke test: nunca aprobar nada automaticamente.
    return Promise.resolve({ outcome: { outcome: 'cancelled' } });
  },
  onExit: (code) => console.log('\n[agent exit]', code),
});

try {
  await agent.ensure();
  console.log('[smoke] agente listo, creando sesion en', config.defaultCwd);
  const res = await agent.newSession(config.defaultCwd);
  console.log('[smoke] sessionId:', res.sessionId);
  console.log('[smoke] modes:', JSON.stringify(res.modes?.availableModes?.map(m => m.id)));
  console.log('[smoke] models:', JSON.stringify(res.models?.availableModels?.map(m => m.modelId)));
  console.log('[smoke] prompt:', promptText);
  const out = await agent.prompt(res.sessionId, [{ type: 'text', text: promptText }]);
  console.log('\n[smoke] stopReason:', out.stopReason);
} catch (e) {
  console.error('[smoke] ERROR:', e);
  process.exitCode = 1;
} finally {
  agent.kill();
}
