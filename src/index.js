// Punto de entrada: arranca el agente `devin acp` y el bot de Discord.
import { config } from './config.js';
import { DevinAgent } from './devin-agent.js';
import { createBotRuntime } from './bot.js';

const runtime = createBotRuntime();

const agent = new DevinAgent({
  exePath: config.devinExe,
  onUpdate: (p) => runtime.onAgentUpdate(p),
  onPermission: (p) => runtime.onPermissionRequest(p),
  onExit: () => runtime.onAgentExit(),
});
runtime.setAgent(agent);

// Calentar el agente en segundo plano: el primer initialize puede tardar
// decenas de segundos (checks de red). Las sesiones lo garantizan igualmente.
void agent
  .ensure()
  .then(() => console.log('[devin] agente ACP listo'))
  .catch((e) => console.error('[devin] agente no disponible:', e?.message || e));

process.on('SIGINT', () => {
  agent.kill();
  process.exit(0);
});

await runtime.start();
console.log(`[devin-discord] corriendo — exe: ${config.devinExe} · cwd por defecto: ${config.defaultCwd}`);
