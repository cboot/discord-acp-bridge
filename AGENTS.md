# devin-discord

Bot de Discord que envuelve `devin acp` (Agent Client Protocol sobre stdio).
Un mensaje en un canal vigilado crea un **hilo = una sesión Devin** en el
`cwd` (proyecto) configurado para ese canal; los mensajes dentro del hilo son
prompts y las respuestas llegan en streaming.

## Ejecutar

```bash
npm install
npm start          # o doble clic en devin-discord.bat
```

`restart-devin-discord.bat` reinicia el bot en background: mata solo el
`node.exe` que escucha el puerto 39171 y lo relanza con logs en
`data/bot.log` / `data/bot-restart.log`. El arranque nuevo se crea vía WMI
(`Win32_Process.Create`) fuera del árbol actual; esto es necesario porque un
reinicio puede pedirlo una sesión Discord que vive dentro del propio bridge
y, si el reemplazo es hijo de esa rama, muere durante el auto-reinicio.

`scripts/install-startup.ps1` registra `devin-discord.bat` en el arranque del
usuario actual creando `devin-discord.lnk` en la carpeta Startup de Windows
(el acceso directo se abre minimizado). Para quitarlo:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-startup.ps1 -Uninstall
```

`scripts/install-startup-task.ps1` registra una tarea de arranque de Windows
(`DevinDiscordBridge`) que ejecuta el puente **sin necesidad de iniciar sesión**.
Usa `LogonType S4U` para el usuario actual (sin guardar contraseña), espera 30
segundos tras el arranque y lanza `scripts/start-devin-discord-unattended.cmd`;
ese wrapper ajusta variables de perfil, invoca `devin-discord.bat` y escribe en
`data/startup-task.log`. El instalador se auto-eleva por UAC y antes de registrar
la tarea definitiva comprueba `devin auth status` y conectividad HTTPS con Discord
mediante una tarea temporal S4U.
Para quitarla:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-startup-task.ps1 -Uninstall
```

Requiere `.env` (ver `.env.example`): `DISCORD_BOT_TOKEN` (bot dedicado
`Devin-Local-AI`, NO el de OpenClaw), `ALLOWED_USER_IDS` (Discord IDs).

## Canales = proyectos (`channels.json`)

`channels.json` (raíz del proyecto) define qué canales de Discord atiende el
bot y a qué ruta del PC corresponde cada uno:

```json
[
  { "name": "devin",        "cwd": "C:\\Desarrollo\\virtual-workspace" },
  { "name": "devin-raspi",  "cwd": "C:\\Desarrollo\\RaspiPC" },
  { "id": "123456789",      "cwd": "C:\\Desarrollo\\otro-proyecto" }
]
```

- `name` se busca en el guild; `id` fija el canal directamente (tiene prioridad).
- Si `channels.json` no existe, se usa un único canal desde
  `DEVIN_CHANNEL_ID`/`DEVIN_CHANNEL_NAME`/`DEVIN_CWD` del `.env`.
- Cada hilo hereda el `cwd` de su canal padre (persistido en
  `data/threads.json`); `!cwd` lo cambia por sesión si hace falta.
- Cambio de config → reiniciar el bot (`node src/index.js`).

## Tareas programadas

El bot incorpora un scheduler persistente en `data/tasks.json`
(`src/task-scheduler.js`). Solo lo pueden usar usuarios de `ALLOWED_USER_IDS`.
Por defecto cada ejecución crea un **hilo nuevo** en el canal/proyecto
configurado y, por tanto, una sesión Devin independiente: las ejecuciones no
comparten contexto conversacional entre sí salvo que el prompt escriba/lea
estado en el proyecto. Con `--thread "nombre"` la tarea usa en cambio un hilo
persistente con ese nombre exacto: lo busca entre los hilos activos/archivados
del canal y lo crea si no existe. Aunque el hilo se reutilice, cada ejecución
arranca una sesión Devin nueva para no acumular contexto/coste conversacional.

Comandos Discord (también dentro de hilos):

```text
!task list
!task show <id>
!task add --channel devin-raspipc --in 10m -- Revisar logs y resumir errores
!task add --channel devin-raspipc --at "2026-12-29 09:00" -- Hacer copia de seguridad
!task add --channel devin-raspipc --cron "30 8 * * *" -- Revisar el proyecto cada mañana
!task run <id>
!task pause <id>
!task resume <id>
!task remove <id>
```

- Si `!task add` se usa en un canal vigilado o en un hilo suyo, `--channel` es
  opcional. El canal también puede indicar `cwd` por defecto; `--cwd` lo pisa.
- Opciones de `add`: `--mode` (por defecto `smart`), `--model`, `--title`,
  `--thread`, `--tz` para cron y `--cwd`. El cron usa la zona horaria local del
  PC si no se indica `--tz`. `--thread "nombre"` reutiliza ese hilo exacto,
  creándolo si no existe. Evita `--mode bypass` en tareas desatendidas salvo
  prompts muy acotados: no habrá nadie necesariamente mirando los botones de
  permiso.
- Una tarea única vencida mientras el bot estaba apagado se ejecuta al arrancar
  (catch-up). En cron solo se recupera la última ocurrencia pendiente, no todas.
- `!task run` lanza una ejecución manual en background. No consume una tarea
  futura; si la ejecución ya estaba vencida, sí la consume para evitar duplicados.
- `!cancel` dentro del hilo de ejecución cancela el turno como cualquier otra
  sesión. `!task remove` no cancela una ejecución ya en curso.
- Concurrencia/intervalo: `TASK_MAX_CONCURRENT` (2 por defecto) y
  `TASK_INTERVAL_MS` (30000 por defecto) en `.env`.
- Smoke test sin Discord: `npm run test:tasks`.

### Control local para agentes

Además de los comandos Discord, el bot expone una API local autenticada en
`127.0.0.1:TASK_CONTROL_PORT` (puerto `39172` por defecto). No escucha en la
red. Si `TASK_CONTROL_TOKEN` está vacío, el token se deriva localmente del
token del bot mediante SHA-256; los agentes no necesitan conocer el token de
Discord porque `scripts/taskctl.mjs` lo carga desde `.env`.

CLI para agentes y pruebas (salida JSON):

```bash
node scripts/taskctl.mjs channels
node scripts/taskctl.mjs list
node scripts/taskctl.mjs add --channel devin-raspipc --in 10m -- Revisar logs
node scripts/taskctl.mjs run <id>
node scripts/taskctl.mjs pause <id>
node scripts/taskctl.mjs resume <id>
node scripts/taskctl.mjs remove <id>
```

No editar `data/tasks.json` directamente mientras el bot está en ejecución: el
scheduler mantiene estado en memoria y los cambios manuales no activan
ejecuciones. Usar `taskctl` o los comandos Discord. La skill global de Devin
`devin-discord-tasks` está en
`C:\Users\Carlos\AppData\Roaming\devin\skills\devin-discord-tasks\SKILL.md` y
enseña este flujo en lenguaje natural. `scripts/taskctl-test-server.mjs` levanta
un servidor falso en el mismo puerto/token para probar la CLI sin Discord.

Para tareas batch independientes del bot/Discord existe
`scripts/run-devin-task.ps1`, pensado para el Programador de tareas de Windows:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File scripts\run-devin-task.ps1 `
  -Cwd C:\Desarrollo\virtual-workspace `
  -PromptFile C:\Desarrollo\tareas\auditoria.md `
  -Mode smart `
  -LogFile C:\Desarrollo\devin-discord\data\batch-task.log
```

Ese script usa `devin --print` y no tiene permisos interactivos ni hilo de
Discord; reservarlo para prompts acotados y de bajo riesgo.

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
- `src/task-scheduler.js` — scheduler persistente (`data/tasks.json`) con
  catch-up y concurrencia limitada; `src/task-command-utils.js` parsea los
  argumentos de `!task add`/`taskctl`.
- `src/task-control.js` — API HTTP local autenticada (`127.0.0.1`) para que
  agentes locales gestionen el scheduler vivo sin editar `tasks.json`.

## Notas

- Modos ACP de devin: `ask` (pide permiso por tool), `accept-edits`, `smart`,
  `plan`, `bypass`. `!mode <id>` cambia el modo por sesión.
- Adjuntos: imágenes → content blocks ACP (se pasan como PNG/JPEG/WebP; otros
  formatos se convierten a WebP y, si falla la conversión, se guardan como
  fichero); `.txt`/texto → inline en el prompt; binarios →
  `data/inbox/<threadId>/` y se menciona la ruta.
- Salida: imágenes del agente (`agent_message_chunk` image/resource blob) se
  envían como adjuntos; los ficheros imagen tocados en el turno se adjuntan al
  resumen `📄 ficheros tocados`; si el prompt pide ver/mostrar una imagen, las
  imágenes leídas durante ese turno también se adjuntan al final.
- Si el agente anuncia `cognition.ai/midTurnPrompts`, un mensaje normal durante
  un turno se envía como `session/prompt` mid-turn (steering, reacción 🧭);
  `!queue <texto>` lo encola para el final del turno (⌛).
- El bot necesita en cada canal: Enviar mensajes, Crear hilos públicos, Enviar
  en hilos, Historial, Reacciones, Adjuntos, Embeds. NO necesita Gestionar
  canales (los canales se crean a mano en Discord).
- `scripts/acp-smoke.mjs` — prueba del pipeline ACP sin Discord.
- El SDK 0.13.x loguea "Method not found" para notificaciones propietarias
  `_cognition.ai/*` — ruido cosmético en consola, inofensivo. NO subir a SDK 2.x
  (API incompatible).
