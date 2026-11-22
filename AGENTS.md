# devin-discord

Bot de Discord que envuelve `devin acp` (Agent Client Protocol sobre stdio).
Un mensaje en el canal lobby crea un **hilo = una sesión Devin**; los mensajes
dentro del hilo son prompts y las respuestas llegan en streaming.

## Ejecutar

```bash
npm install
npm start          # o doble clic en devin-discord.bat
```

Requiere `.env` (ver `.env.example`): `DISCORD_BOT_TOKEN` (bot dedicado
`Devin-Local-AI`, NO el de OpenClaw), `ALLOWED_USER_IDS` (Discord IDs).

## Notas de operación

- **Instancia única**: `index.js` reserva el puerto local 39171; una segunda
  instancia aborta. Nunca ejecutar dos `node src/index.js` a la vez — dos bots
  comparten el token de Discord y procesan cada mensaje por duplicado.
- Al depurar procesos: matar SOLO `node.exe` con `src/index.js`; los
  `devin.exe acp` pueden ser esta misma sesión u otras del usuario — no tocarlos.
- Credenciales fuente del bot: `C:\Users\Carlos\keys\discord\devin-local-ai.env`

## Arquitectura

- `src/devin-agent.js` — spawn de `devin.exe acp`, `ClientSideConnection` del
  SDK `@agentclientprotocol/sdk@0.13.x`. NO anuncia capacidad `fs` → todas las
  escrituras/ejecuciones pasan por `session/request_permission`.
- `src/bot.js` — discord.js: routing lobby→hilo, comandos `!`, permisos con
  botones, persistencia `data/threads.json` (threadId → sessionId; al reiniciar
  se intenta `session/load` y se suprime el replay del historial).
- `src/thread-renderer.js` — render de `session/update`: texto agente en mensaje
  vivo editado (chunking 1900), actividad de tools en mensaje de estado.

## Notas

- Modos ACP de devin: `ask` (pide permiso por tool), `accept-edits`, `smart`,
  `plan`, `bypass`. `!mode <id>` cambia el modo por sesión.
- Adjuntos: imágenes → content blocks ACP; otros archivos → `data/inbox/<threadId>/`
  y se menciona la ruta en el prompt.
- El bot necesita en el canal: Enviar mensajes, Crear hilos públicos, Enviar en
  hilos, Historial, Reacciones, Adjuntos, Embeds. NO necesita Gestionar canales
  (el canal lobby se crea a mano en Discord).
- `scripts/acp-smoke.mjs` — prueba del pipeline ACP sin Discord.
- El SDK 0.13.x loguea "Method not found" para notificaciones propietarias
  `_cognition.ai/*` — ruido cosmético en consola, inofensivo. NO subir a SDK 2.x
  (API incompatible).
