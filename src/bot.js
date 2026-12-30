// Bot de Discord -> `devin acp`.
// - Canales vigilados (channels.json): cada mensaje de nivel superior crea
//   un hilo = una sesion ACP en el cwd configurado para ese canal/proyecto.
// - Dentro del hilo: los mensajes se envian como prompts; updates fluyen de vuelta.
// - session/request_permission -> botones Aprobar/Rechazar en el hilo.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { config, isAllowedUser } from './config.js';
import { ThreadRenderer } from './thread-renderer.js';
import { TaskScheduler } from './task-scheduler.js';
import { parseTaskAddArgs, scheduleFromTaskOptions } from './task-command-utils.js';
import { startTaskControlServer } from './task-control.js';

const EPHEMERAL = MessageFlags.Ephemeral;
const PERM_ID_RE = /^dvp:([A-Za-z0-9]+):(\d+)$/;

function clip(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function short(id) {
  return id ? String(id).slice(0, 8) : '?';
}
function log(...a) {
  console.log(new Date().toISOString().slice(11, 19), ...a);
}

const IMAGE_PROMPT_RE = /\b(?:mu[ée]stra\w*|ens[ée]ña\w*|show\w*|display\w*|ver)\b[\s\S]{0,120}?\b(?:imagen|image|img|sprite|foto|captura|screenshot)\b/i;

function blocksAskForImages(blocks) {
  const text = (blocks || []).map((b) => (b?.type === 'text' ? b.text : '')).join('\n');
  return IMAGE_PROMPT_RE.test(text);
}

const MODEL_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

function normalizeMime(mime) {
  return String(mime || '').split(';')[0].trim().toLowerCase();
}

async function imageBlockForModel(buf, mime) {
  mime = normalizeMime(mime);
  if (MODEL_IMAGE_MIMES.has(mime)) {
    return {
      type: 'image',
      data: buf.toString('base64'),
      mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
    };
  }
  const converted = await sharp(buf)
    .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 88 })
    .toBuffer();
  return { type: 'image', data: converted.toString('base64'), mimeType: 'image/webp' };
}

export function createBotRuntime() {
  let agent = null;
  let client = null;
  let scheduler = null;
  let taskControlServer = null;
  // channelId -> { name, cwd } — cada canal vigilado es un proyecto distinto
  const lobbyChannels = new Map();

  const sessions = new Map(); // threadId -> session
  const taskThreadLocks = new Map();
  const persisted = loadPersisted();
  const permissions = new Map(); // key -> pending permission
  let permSeq = 0;

  // ---------- persistencia threadId -> sesion ACP ----------

  function persistFile() {
    for (const [tid, s] of sessions) {
      if (s.acpSessionId) {
        persisted[tid] = { acpSessionId: s.acpSessionId, cwd: s.cwd, modeId: s.modeId, modelId: s.modelId };
      }
    }
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      fs.writeFileSync(path.join(config.dataDir, 'threads.json'), JSON.stringify(persisted, null, 2));
    } catch (e) {
      console.error('[persist] write fallo:', e.message);
    }
  }

  function loadPersisted() {
    try {
      const f = path.join(config.dataDir, 'threads.json');
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {
      console.error('[persist] read fallo:', e.message);
    }
    return {};
  }

  // ---------- sesiones ----------

  function getSession(thread, cwd) {
    let s = sessions.get(thread.id);
    if (s) return s;
    const p = persisted[thread.id];
    s = {
      threadId: thread.id,
      thread,
      acpSessionId: p?.acpSessionId ?? null,
      cwd: p?.cwd || cwd || channelCwdFor(thread) || config.defaultCwd,
      modeId: p?.modeId ?? null,
      modelId: p?.modelId ?? null,
      configOptions: null,
      modelConfigId: null,
      modes: null,
      models: null,
      busy: false,
      activePrompts: 0,
      sessionReady: null,
      needsLoad: !!p?.acpSessionId,
      queue: [],
      ackReaction: null,
      renderer: new ThreadRenderer(thread),
    };
    sessions.set(thread.id, s);
    return s;
  }

  // cwd del proyecto asociado al canal padre del hilo (si está vigilado)
  function channelCwdFor(thread) {
    const parentId = thread?.parentId || thread?.parent?.id;
    return parentId ? lobbyChannels.get(parentId)?.cwd : null;
  }

  function findSessionByAcp(acpSessionId) {
    for (const s of sessions.values()) if (s.acpSessionId === acpSessionId) return s;
    return null;
  }

  function configOptionFor(configOptions, category) {
    return (configOptions || []).find((o) => o?.category === category || o?.id === category) || null;
  }

  function flattenConfigSelectOptions(opt) {
    const out = [];
    for (const o of opt?.options || []) {
      if (Array.isArray(o?.options)) out.push(...o.options);
      else if (o?.value) out.push(o);
    }
    return out;
  }

  function applyConfigOptions(s, configOptions) {
    if (!Array.isArray(configOptions)) return;
    s.configOptions = configOptions;
    const modelOpt = configOptionFor(configOptions, 'model');
    if (modelOpt) {
      s.modelConfigId = modelOpt.id || 'model';
      if (modelOpt.currentValue) s.modelId = modelOpt.currentValue;
      s.models = flattenConfigSelectOptions(modelOpt).map((o) => ({
        modelId: o.value,
        name: o.name || o.value,
        description: o.description || null,
      }));
    }
  }

  function applySessionMeta(s, res) {
    if (res?.modes) {
      s.modes = res.modes.availableModes || null;
      if (res.modes.currentModeId) s.modeId = res.modes.currentModeId;
    }
    if (res?.models) {
      s.models = res.models.availableModels || null;
      if (res.models.currentModelId) s.modelId = res.models.currentModelId;
    }
    applyConfigOptions(s, res?.configOptions);
    s.renderer.setModeModel(s.modeId, s.modelId);
  }

  function ensureAcpSession(s) {
    if (s.acpSessionId && !s.needsLoad) return Promise.resolve(s.acpSessionId);
    if (!s.sessionReady) {
      s.sessionReady = (async () => {
        await agent.ensure();

        if (s.acpSessionId && s.needsLoad) {
          // El proceso agente se reinició: intentar restaurar la sesion persistida.
          // session/load re-emite el historial por session/update -> lo suprimimos.
          s.renderer.beginSuppress();
          try {
            const res = await agent.loadSession(s.acpSessionId, s.cwd);
            const suppressed = await s.renderer.endSuppressWhenQuiet();
            s.needsLoad = false;
            applySessionMeta(s, res);
            log(`[session] reanudada ${s.acpSessionId} en thread ${s.threadId}`);
            await s.renderer.system(
              `↩️ sesión reanudada (\`${short(s.acpSessionId)}\`, ${suppressed} updates de historial omitidos)`,
            );
            persistFile();
            return s.acpSessionId;
          } catch (e) {
            s.renderer.endSuppress();
            log(`[session] loadSession ${s.acpSessionId} fallo: ${e?.message || e}`);
            s.acpSessionId = null;
          }
        }

        const res = await agent.newSession(s.cwd);
        s.acpSessionId = res.sessionId;
        s.needsLoad = false;
        applySessionMeta(s, res);
        persistFile();
        log(`[session] nueva ${res.sessionId} en thread ${s.threadId} (cwd=${s.cwd})`);
        await s.renderer.system(
          `⚡ sesión \`${short(res.sessionId)}\` · cwd \`${s.cwd}\`${s.modeId ? ` · mode \`${s.modeId}\`` : ''}`,
        );
        return s.acpSessionId;
      })().finally(() => {
        s.sessionReady = null;
      });
    }
    return s.sessionReady;
  }

  // ---------- prompts ----------

  async function buildBlocks(msg) {
    const textParts = [];
    const clean = (msg.content || '').trim();
    if (clean) textParts.push(clean);

    const imageBlocks = [];
    const inboxDir = path.join(config.dataDir, 'inbox', msg.channelId);
    let saved = 0;
    for (const att of msg.attachments.values()) {
      if (att.size > 20 * 1024 * 1024) continue;
      const isImage = att.contentType?.startsWith('image/') && imageBlocks.length < config.maxImages;
      try {
        const res = await fetch(att.url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        const name = String(att.name || '');
        const isText =
          att.contentType?.startsWith('text/') ||
          /\.(txt|md|markdown|log|csv|json|ya?ml|ini|cfg|env|js|ts|py|php|html?|css|sh|bat)$/i.test(name);
        let handledImage = false;
        if (isImage) {
          try {
            imageBlocks.push(await imageBlockForModel(buf, att.contentType));
            handledImage = true;
          } catch (e) {
            log(`[attach] ${att.name}: conversión de imagen falló (${e.message}); se guarda como fichero`);
          }
        }
        if (!handledImage && isText && buf.length < 200 * 1024) {
          // Adjuntos de texto (p.ej. mensaje largo convertido a .txt por Discord):
          // ir directo al prompt en vez de obligar al agente a leer el fichero.
          const body = buf.toString('utf8').slice(0, 100 * 1024);
          textParts.push(`[contenido de ${name}]:\n${body}`);
        } else if (!handledImage && saved < 5) {
          fs.mkdirSync(inboxDir, { recursive: true });
          const safe = String(att.name || 'file').replace(/[^\w.\- ()\[\]]/g, '_');
          const dest = path.join(inboxDir, `${Date.now()}-${safe}`);
          fs.writeFileSync(dest, buf);
          textParts.push(`[adjunto: ${att.name} -> ${dest}]`);
          saved++;
        }
      } catch (e) {
        log(`[attach] ${att.name}: ${e.message}`);
      }
    }

    const blocks = [];
    const text = textParts.join('\n').trim();
    if (text) blocks.push({ type: 'text', text });
    blocks.push(...imageBlocks);
    return blocks;
  }

  async function trackPrompt(s, blocks, { midTurn = false } = {}) {
    s.activePrompts++;
    s.busy = true;
    if (blocksAskForImages(blocks)) s.renderer.wantImages = true;
    if (!midTurn) {
      s.renderer.turnActive = true;
      s.renderer.sealSegment();
    }
    let stopReason;
    let promptError = null;
    try {
      const sessionId = await ensureAcpSession(s);
      log(`[prompt] ${s.threadId} -> ${sessionId} (${blocks.length} bloques${midTurn ? ', mid-turn' : ''})`);
      const res = await agent.prompt(sessionId, blocks);
      stopReason = res?.stopReason;
      log(`[prompt] ${sessionId} fin: ${res?.stopReason}${midTurn ? ' (mid-turn)' : ''}`);
    } catch (e) {
      promptError = e?.message || String(e);
      log(`[prompt] error session=${s.acpSessionId}:`, e);
      if (/session|unknown|invalid|not found|load/i.test(promptError)) s.needsLoad = true;
    } finally {
      s.activePrompts--;
      if (s.activePrompts === 0) {
        await finishTurn(s, { stopReason, promptError });
      } else if (promptError) {
        await s.renderer.error(`prompt falló: ${clip(promptError, 400)}`);
      }
    }
    return { stopReason, promptError, acpSessionId: s.acpSessionId };
  }

  async function finishTurn(s, { stopReason, promptError } = {}) {
    await s.renderer.endTurn(stopReason);
    if (promptError) await s.renderer.error(`prompt falló: ${clip(promptError, 400)}`);
    const ack = s.ackReaction;
    s.ackReaction = null;
    if (ack) {
      const reaction = await ack;
      if (reaction && client?.user) await reaction.users.remove(client.user.id).catch(() => {});
    }
    await s.renderer.sendReadImages(s.cwd).catch(() => {});
    await s.renderer.editedFilesSummary(s.cwd).catch(() => {});
    const next = s.queue.shift();
    if (next) {
      void trackPrompt(s, next.blocks || next);
    } else {
      s.busy = false;
    }
  }

  async function enqueuePrompt(thread, msg) {
    const s = getSession(thread);
    const blocks = await buildBlocks(msg);
    if (!blocks.length) {
      await msg.reply('No encontré contenido en el mensaje (texto, imagen o adjunto).').catch(() => {});
      return;
    }
    if (s.activePrompts > 0 && agent?.midTurnPrompts) {
      void trackPrompt(s, blocks, { midTurn: true });
      await msg.react('🧭').catch(() => {});
      return;
    }
    if (s.busy || s.activePrompts > 0) {
      s.queue.push({ blocks });
      await msg.react('⌛').catch(() => {});
      return;
    }
    s.ackReaction = msg.react('👀').catch(() => null);
    await trackPrompt(s, blocks);
  }

  // ---------- hilo nuevo desde el lobby ----------

  function makeThreadName(msg) {
    let t = (msg.content || '')
      .replace(/\s+/g, ' ')
      .replace(/[#`>_*~|[\]()]/g, '')
      .trim();
    if (!t) t = 'adjuntos';
    return `🧵 ${t}`.slice(0, 95);
  }

  async function startThreadSession(msg) {
    let thread;
    try {
      thread = await msg.startThread({ name: makeThreadName(msg), autoArchiveDuration: 10080 });
    } catch (e) {
      await msg.reply(`No pude crear el hilo: ${e.message}`).catch(() => {});
      return;
    }
    getSession(thread, lobbyChannels.get(msg.channelId)?.cwd); // registra renderer/persistencia
    await enqueuePrompt(thread, msg);
  }

  // ---------- tareas programadas ----------

  function ensureScheduler() {
    if (!scheduler) {
      scheduler = new TaskScheduler({
        file: path.join(config.dataDir, 'tasks.json'),
        intervalMs: config.taskIntervalMs,
        maxConcurrent: config.taskMaxConcurrent,
        logger: (...a) => log(...a),
        runner: (task, opts) => runScheduledTask(task, opts),
      });
    }
    return scheduler;
  }

  function startTaskControl() {
    if (taskControlServer) return taskControlServer;
    taskControlServer = startTaskControlServer({
      port: config.taskControlPort,
      token: config.taskControlToken,
      scheduler: ensureScheduler(),
      listChannels: listWatchedChannels,
      resolveChannel: resolveWatchedChannel,
      logger: (...a) => log(...a),
    });
    return taskControlServer;
  }

  function defaultTaskChannelId(msg) {
    if (lobbyChannels.has(msg.channelId)) return msg.channelId;
    const parentId = msg.channel?.parentId;
    if (msg.channel?.isThread?.() && lobbyChannels.has(parentId)) return parentId;
    return null;
  }

  function listWatchedChannels() {
    return [...lobbyChannels.entries()].map(([id, info]) => ({ id, name: info.name, cwd: info.cwd }));
  }

  function resolveWatchedChannel(ref) {
    if (!ref) {
      if (lobbyChannels.size === 1) {
        const [id, info] = lobbyChannels.entries().next().value;
        return { id, ...info };
      }
      throw new Error('falta channel');
    }
    const raw = String(ref).trim().replace(/^<#(\d+)>$/, '$1');
    const q = raw.replace(/^#/, '').toLowerCase();
    for (const [id, info] of lobbyChannels) {
      if (id === raw || String(info.name || '').toLowerCase() === q) return { id, ...info };
    }
    throw new Error(`canal no vigilado o desconocido: \`${ref}\``);
  }

  function resolveTaskChannel(ref, msg) {
    if (!ref) {
      const id = defaultTaskChannelId(msg);
      if (!id) throw new Error('no puedo inferir el canal; usa `--channel <nombre|id>`');
      return { id, ...lobbyChannels.get(id) };
    }
    return resolveWatchedChannel(ref);
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('es-ES', {
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function taskScheduleText(task) {
    if (task.schedule.type === 'at') return `una vez: ${fmtDate(task.schedule.at)}`;
    return `cron: \`${task.schedule.cron}\`${task.schedule.timezone ? ` (${task.schedule.timezone})` : ''}`;
  }

  function formatTaskLine(task) {
    const state = task.runState === 'running' ? '🟢 ejecutando' : task.enabled ? 'activa' : 'pausada/completada';
    const last = task.lastRunStatus ? ` · última: ${task.lastRunStatus}` : '';
    return `\`${task.id}\` ${clip(task.title, 45)} — ${state} · próxima: ${fmtDate(task.nextRunAt)}${last}`;
  }

  async function cmdTask(msg, text) {
    const sched = ensureScheduler();
    const m = /^\s*(\S+)?(?:\s+([\s\S]*))?$/.exec(String(text || ''));
    const sub = (m?.[1] || 'list').toLowerCase();
    const rest = m?.[2] || '';

    if (sub === 'help') return replyTaskHelp(msg);

    if (sub === 'list') {
      const tasks = sched.list();
      const lines = tasks.slice(0, 20).map(formatTaskLine);
      const more = tasks.length > 20 ? `\n… y ${tasks.length - 20} más` : '';
      return msg.reply(`**Tareas programadas** (${tasks.length})\n${lines.join('\n') || '(ninguna)'}${more}\n\n\`!task help\` para sintaxis.`).catch(() => {});
    }

    if (sub === 'show') {
      const task = sched.find(rest);
      if (!task) return msg.reply('Tarea no encontrada (o coincide con varias).').catch(() => {});
      return msg.reply(clip([
        `**Tarea \`${task.id}\`** — ${task.title}`,
        `estado: ${task.runState === 'running' ? 'ejecutando' : task.enabled ? 'activa' : 'pausada/completada'}`,
        `canal: \`${task.channelName || task.channelId}\` · cwd: \`${task.cwd}\``,
        task.threadName ? `hilo persistente: \`${task.threadName}\`` : '',
        `mode: \`${task.mode || 'agente'}\`${task.model ? ` · model: \`${task.model}\`` : ''}`,
        taskScheduleText(task),
        `próxima: ${fmtDate(task.nextRunAt)} · última: ${fmtDate(task.lastRunAt)} · ejecuciones: ${task.runCount}`,
        task.lastError ? `último error: ${clip(task.lastError, 300)}` : '',
        '',
        '```',
        clip(task.prompt, 900),
        '```',
      ].filter(Boolean).join('\n'), 1900)).catch(() => {});
    }

    if (sub === 'add') {
      try {
        const { opts, prompt } = parseTaskAddArgs(rest);
        const channel = resolveTaskChannel(opts.channel, msg);
        const cwd = opts.cwd
          ? (path.isAbsolute(opts.cwd) ? path.resolve(opts.cwd) : path.resolve(channel.cwd, opts.cwd))
          : channel.cwd;
        if (!fs.statSync(cwd).isDirectory()) throw new Error(`cwd no es un directorio: ${cwd}`);
        const task = sched.add({
          title: opts.title,
          prompt,
          channelId: channel.id,
          channelName: channel.name,
          cwd,
          mode: opts.mode || 'smart',
          model: opts.model || null,
          threadName: opts.thread,
          schedule: scheduleFromTaskOptions(opts),
          createdBy: msg.author.id,
        });
        return msg.reply(`✅ tarea \`${task.id}\` creada · próxima: ${fmtDate(task.nextRunAt)}\n${taskScheduleText(task)}`).catch(() => {});
      } catch (e) {
        return msg.reply(`Error creando tarea: ${e.message}`).catch(() => {});
      }
    }

    if (sub === 'run' || sub === 'retry') {
      try {
        const { task } = sched.runNow(rest);
        await msg.reply(`▶️ ejecución manual de \`${task.id}\` iniciada; crearé un hilo en \`${task.channelName || task.channelId}\`.`).catch(() => {});
        return;
      } catch (e) {
        return msg.reply(`Error: ${e.message}`).catch(() => {});
      }
    }

    if (sub === 'pause' || sub === 'disable') {
      const task = sched.pause(rest);
      return msg.reply(task ? `⏸️ tarea \`${task.id}\` pausada.` : 'Tarea no encontrada.').catch(() => {});
    }

    if (sub === 'resume' || sub === 'enable') {
      try {
        const task = sched.resume(rest);
        return msg.reply(task ? `▶️ tarea \`${task.id}\` activada · próxima: ${fmtDate(task.nextRunAt)}.` : 'Tarea no encontrada.').catch(() => {});
      } catch (e) {
        return msg.reply(`Error activando tarea: ${e.message}`).catch(() => {});
      }
    }

    if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
      const task = sched.remove(rest);
      return msg.reply(task ? `🗑️ tarea \`${task.id}\` eliminada.` : 'Tarea no encontrada.').catch(() => {});
    }

    return replyTaskHelp(msg);
  }

  async function replyTaskHelp(msg) {
    await msg.reply([
      '**Tareas programadas**',
      '`!task list` — lista tareas',
      '`!task show <id>` — detalle',
      '`!task add --channel <canal> --in 10m -- <prompt>` — una vez',
      '`!task add --channel <canal> --at "2026-12-29 09:00" -- <prompt>` — fecha exacta',
      '`!task add --channel <canal> --cron "30 8 * * *" -- <prompt>` — recurrente',
      '`!task run <id>` — ejecutar ahora',
      '`!task pause <id>` / `!task resume <id>` — pausar/activar',
      '`!task remove <id>` — eliminar',
      '',
      'Opciones de `add`: `--cwd`, `--mode` (por defecto `smart`), `--model`, `--title`, `--thread`, `--tz`.',
      '`--thread "nombre"` reutiliza ese hilo exacto, creándolo si no existe.',
      'Si el comando se usa dentro de un canal/hilo vigilado, `--channel` es opcional.',
    ].join('\n')).catch(() => {});
  }

  async function withTaskThreadLock(key, fn) {
    while (taskThreadLocks.has(key)) {
      await taskThreadLocks.get(key).catch(() => {});
    }
    let release;
    const lock = new Promise((resolve) => {
      release = resolve;
    });
    taskThreadLocks.set(key, lock);
    try {
      return await fn();
    } finally {
      if (taskThreadLocks.get(key) === lock) taskThreadLocks.delete(key);
      release();
    }
  }

  function threadMatchesName(thread, wanted) {
    return String(thread?.name || '').trim() === wanted;
  }

  function newestMatchingThread(threads, wanted) {
    return [...(threads?.values?.() || [])]
      .filter((thread) => threadMatchesName(thread, wanted))
      .sort((a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0))[0] || null;
  }

  async function findPersistentTaskThread(channel, task, wanted) {
    if (task.lastThreadId) {
      const byId = await channel.threads.fetch(task.lastThreadId).catch(() => null);
      if (threadMatchesName(byId, wanted)) return byId;
    }
    const active = await channel.threads.fetchActive().catch((e) => {
      log(`[tasks] no se pudieron listar hilos activos de ${channel.id}: ${e.message}`);
      return null;
    });
    const activeMatch = newestMatchingThread(active?.threads, wanted);
    if (activeMatch) return activeMatch;
    const archived = await channel.threads.fetchArchived({ type: 'public', limit: 100 }).catch((e) => {
      log(`[tasks] no se pudieron listar hilos archivados de ${channel.id}: ${e.message}`);
      return null;
    });
    return newestMatchingThread(archived?.threads, wanted);
  }

  async function createTaskThread(channel, name) {
    return channel.threads.create({
      name,
      autoArchiveDuration: 10080,
      type: ChannelType.PublicThread,
    });
  }

  async function obtainTaskThread(channel, task) {
    const persistentName = String(task.threadName || '').trim();
    if (!persistentName) {
      return { thread: await createTaskThread(channel, clip(`⏰ ${task.title || task.id}`, 95)), reused: false };
    }
    const key = `${channel.id}:${persistentName.toLowerCase()}`;
    return withTaskThreadLock(key, async () => {
      const existing = await findPersistentTaskThread(channel, task, persistentName);
      if (!existing) return { thread: await createTaskThread(channel, persistentName), reused: false };
      if (existing.locked) throw new Error(`el hilo persistente está bloqueado: ${persistentName}`);
      if (existing.archived) {
        try {
          await existing.setArchived(false);
        } catch (e) {
          throw new Error(`no pude desarchivar el hilo persistente: ${e.message}`);
        }
      }
      if (!existing.joined && existing.joinable) await existing.join().catch(() => {});
      return { thread: existing, reused: true };
    });
  }

  async function runScheduledTask(task, { manual = false } = {}) {
    let channel = null;
    let thread = null;
    try {
      channel = await client.channels.fetch(task.channelId).catch(() => null);
      if (!channel?.isTextBased() || !channel.threads) throw new Error(`canal no disponible: ${task.channelId}`);
      const info = lobbyChannels.get(channel.id) || {};
      const cwd = task.cwd || info.cwd || config.defaultCwd;
      const obtained = await obtainTaskThread(channel, task);
      thread = obtained.thread;
      const s = getSession(thread, cwd);
      if (s.busy || s.activePrompts > 0) throw new Error('el hilo de la tarea tiene un turno en curso');
      const header = [
        `📅 **tarea programada \`${task.id}\`**${manual ? ' — ejecución manual' : ''}`,
        `cwd: \`${cwd}\` · mode: \`${task.mode || 'agente'}\`${task.model ? ` · model: \`${task.model}\`` : ''}`,
      ];
      if (!obtained.reused) header.push('', task.prompt);
      await thread.send(clip(header.join('\n'), 1900));

      if (s.acpSessionId) await resetSession(s, cwd, 'nueva sesión para ejecución programada');
      await ensureAcpSession(s);
      if (task.mode) {
        await agent.setMode(s.acpSessionId, task.mode);
        s.modeId = task.mode;
        s.renderer.setModeModel(s.modeId, s.modelId);
      }
      if (task.model) {
        const resolved = resolveModel(s, task.model);
        if (!resolved?.value) throw new Error(`modelo no encontrado o ambiguo: ${task.model}`);
        await setSessionModel(s, resolved.value);
      }
      persistFile();

      const promptText = `Ejecuta esta tarea programada titulada "${task.title}".\n\n${task.prompt}`;
      return await trackPrompt(s, [{ type: 'text', text: promptText }]);
    } catch (e) {
      const note = `⚠️ tarea \`${task.id}\` falló al arrancar: ${clip(e?.message || e, 500)}`;
      if (thread) await thread.send(note).catch(() => {});
      else if (channel?.isTextBased()) await channel.send(note).catch(() => {});
      throw e;
    }
  }

  // ---------- comandos ----------

  const NEEDS_SESSION = new Set(['new', 'cancel', 'cwd', 'mode', 'model', 'resume', 'queue']);

  async function handleCommand(msg, sess) {
    const argv = msg.content.trim().split(/\s+/);
    const cmd = argv[0].slice(1).toLowerCase();
    const args = argv.slice(1);

    if (cmd === 'help') return replyHelp(msg);
    if (cmd === 'task' || cmd === 'tasks') return cmdTask(msg, msg.content.trim().slice(argv[0].length).trim());
    if (cmd === 'status') return cmdStatus(msg, sess);
    if (cmd === 'sessions') return cmdSessions(msg, args[0]);
    if (!NEEDS_SESSION.has(cmd)) return msg.reply('Comando desconocido — `!help`').catch(() => {});
    if (!sess) return msg.reply('Este comando solo funciona dentro de un hilo de sesión.').catch(() => {});
    if (sess.busy && cmd !== 'cancel' && cmd !== 'queue') {
      return msg.reply('⏳ Hay un turno en curso — usa `!cancel` primero.').catch(() => {});
    }

    switch (cmd) {
      case 'new':
        return cmdNewSession(msg, sess);
      case 'cancel':
        return cmdCancel(msg, sess);
      case 'queue':
        return cmdQueue(msg, sess, args.join(' '));
      case 'cwd':
        return cmdCwd(msg, sess, args.join(' '));
      case 'mode':
        return cmdMode(msg, sess, args[0]);
      case 'model':
        return cmdModel(msg, sess, args.join(' '));
      case 'resume':
        return cmdResume(msg, sess, args[0]);
    }
  }

  async function replyHelp(msg) {
    await msg.reply(
      [
        '**Comandos** (dentro de un hilo de sesión):',
        '`!new` — nueva sesión ACP en este hilo',
        '`!cancel` — cancela el turno en curso',
        '`!queue <texto>` — envía el mensaje cuando termine el turno actual',
        '`!status` — estado de la sesión',
        '`!cwd <ruta>` — cambia el directorio de trabajo (reinicia la sesión)',
        '`!mode` / `!mode <id>` — ver o cambiar el modo del agente',
        '`!model` / `!model <id>` — ver o cambiar el modelo',
        '`!sessions [n]` — listar sesiones pasadas del agente',
        '`!resume <id>` — cargar una sesión pasada en este hilo',
        '`!task help` — crear y gestionar tareas programadas',
        '',
        'Mientras Devin trabaja, un mensaje normal se envía como guía al turno en curso (🧭). Usa `!queue` si quieres que espere al final.',
        'Cada mensaje nuevo en un canal vigilado crea un **hilo = sesión Devin** en el proyecto de ese canal. `!help` también funciona aquí.',
      ].join('\n'),
    ).catch(() => {});
  }

  async function cmdStatus(msg, sess) {
    if (!sess) {
      const enabledTasks = scheduler?.tasks?.filter((t) => t.enabled).length ?? 0;
      const totalTasks = scheduler?.tasks?.length ?? 0;
      await msg.reply(
        `🤖 agente ACP: ${agent?.running ? 'en marcha' : 'parado'} · sesiones activas: ${sessions.size} · tareas: ${enabledTasks}/${totalTasks} activas`,
      ).catch(() => {});
      return;
    }
    await msg.reply(
      [
        `Sesión \`${short(sess.acpSessionId)}\``,
        `cwd: \`${sess.cwd}\``,
        `mode: \`${sess.modeId ?? '?'}\` · model: \`${sess.modelId ?? '?'}\``,
        `estado: ${sess.busy ? '🟢 trabajando' : 'en espera'}${sess.activePrompts > 1 ? ` · ${sess.activePrompts} prompts en vuelo` : ''}${sess.queue.length ? ` · ${sess.queue.length} en cola` : ''}`,
        sess.needsLoad ? '⚠️ necesita reanudar sesión al próximo mensaje' : '',
      ].filter(Boolean).join('\n'),
    ).catch(() => {});
  }

  async function resetSession(sess, cwd, note) {
    await agent.ensure();
    const res = await agent.newSession(cwd);
    sess.acpSessionId = res.sessionId;
    sess.cwd = cwd;
    sess.needsLoad = false;
    sess.modes = res.modes?.availableModes || sess.modes;
    sess.models = res.models?.availableModels || sess.models;
    applySessionMeta(sess, res);
    persistFile();
    await sess.renderer.system(
      `🆕 ${note} \`${short(res.sessionId)}\` · cwd \`${cwd}\`${sess.modeId ? ` · mode \`${sess.modeId}\`` : ''}`,
    );
  }

  async function cmdNewSession(msg, sess) {
    try {
      await resetSession(sess, sess.cwd, 'nueva sesión');
    } catch (e) {
      await msg.reply(`Error creando sesión: ${e.message}`).catch(() => {});
    }
  }

  async function cmdCancel(msg, sess) {
    try {
      if (sess.acpSessionId) await agent.cancel(sess.acpSessionId);
      cancelPendingPermissions(sess.acpSessionId, '🚫 cancelado por el usuario');
      await msg.reply('🛑 Cancelación enviada.').catch(() => {});
    } catch (e) {
      await msg.reply(`Error: ${e.message}`).catch(() => {});
    }
  }

  async function cmdQueue(msg, sess, text) {
    const body = text.trim();
    if (!body) {
      return msg.reply('Uso: `!queue <mensaje>` — lo envía cuando termine el turno actual.').catch(() => {});
    }
    if (!sess.busy && sess.activePrompts === 0) {
      return msg.reply('No hay turno en curso — envía el mensaje como prompt normal.').catch(() => {});
    }
    sess.queue.push({ blocks: [{ type: 'text', text: body }] });
    await msg.react('⌛').catch(() => {});
    await msg.reply('📥 Encolado para después del turno actual.').catch(() => {});
  }

  async function cmdCwd(msg, sess, p) {
    if (!p) return msg.reply('Uso: `!cwd <ruta absoluta>`').catch(() => {});
    const resolved = path.isAbsolute(p) ? path.resolve(p) : path.resolve(config.defaultCwd, p);
    try {
      if (!fs.statSync(resolved).isDirectory()) throw new Error('no es un directorio');
    } catch {
      return msg.reply(`La ruta \`${resolved}\` no existe o no es un directorio.`).catch(() => {});
    }
    try {
      await resetSession(sess, resolved, 'cwd cambiado');
    } catch (e) {
      await msg.reply(`Error creando sesión: ${e.message}`).catch(() => {});
    }
  }

  function formatModeList(sess) {
    if (!sess.modes?.length) return 'El agente no publica modos para esta sesión.';
    return sess.modes
      .map((m) => `${m.id === sess.modeId ? '★' : '·'} \`${m.id}\` — ${m.name || m.id}${m.description ? ` — ${clip(m.description, 80)}` : ''}`)
      .join('\n');
  }

  async function cmdMode(msg, sess, arg) {
    if (!sess.acpSessionId) return msg.reply('Primero manda un mensaje para crear la sesión.').catch(() => {});
    if (!arg) return msg.reply(`**Modos**\n${formatModeList(sess)}`).catch(() => {});
    try {
      await agent.setMode(sess.acpSessionId, arg);
      sess.modeId = arg;
      sess.renderer.setModeModel(arg, sess.modelId);
      persistFile();
      await msg.reply(`🎛️ modo → \`${arg}\``).catch(() => {});
    } catch (e) {
      await msg.reply(`Error: ${e.message}`).catch(() => {});
    }
  }

  function formatModelList(sess) {
    const models = sess.models || [];
    if (!models.length) return 'El agente no publica modelos para esta sesión.';
    const lines = models.map((m) => `${m.modelId === sess.modelId ? '★' : '·'} \`${m.modelId}\` — ${m.name || m.modelId}`);
    const header = `**Modelos** (${models.length})`;
    const footer = '\n\nUsa `!model <modelId>` para cambiar.';
    let body = '';
    let shown = 0;
    for (const line of lines) {
      if (body.length + line.length + 1 > 1700) break;
      body += `${line}\n`;
      shown++;
    }
    if (shown < lines.length) body += `… y ${lines.length - shown} más — filtra con \`!model <texto>\`\n`;
    return `${header}\n${body}${footer}`;
  }

  function resolveModel(sess, arg) {
    const q = String(arg || '').trim().toLowerCase();
    const models = sess.models || [];
    if (!q || !models.length) return null;
    const exact = models.find((m) => String(m.modelId).toLowerCase() === q || String(m.name || '').toLowerCase() === q);
    if (exact) return { value: exact.modelId };
    const matches = models.filter((m) => String(m.modelId).toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q));
    if (matches.length === 1) return { value: matches[0].modelId };
    if (matches.length > 1) return { matches: matches.slice(0, 8), total: matches.length };
    return null;
  }

  async function setSessionModel(sess, value) {
    const useConfig = sess.modelConfigId || sess.configOptions?.some((o) => o?.id === 'model' || o?.category === 'model');
    if (useConfig) {
      const res = await agent.setConfigOption(sess.acpSessionId, sess.modelConfigId || 'model', value);
      applyConfigOptions(sess, res?.configOptions);
      sess.modelId = configOptionFor(res?.configOptions, 'model')?.currentValue || value;
    } else {
      await agent.setModel(sess.acpSessionId, value);
      sess.modelId = value;
    }
    sess.renderer.setModeModel(sess.modeId, sess.modelId);
    persistFile();
    return sess.modelId;
  }

  async function cmdModel(msg, sess, arg) {
    if (!sess.acpSessionId) return msg.reply('Primero manda un mensaje para crear la sesión.').catch(() => {});
    try {
      if (sess.needsLoad) await ensureAcpSession(sess);
    } catch (e) {
      return msg.reply(`Error reanudando sesión: ${e.message}`).catch(() => {});
    }
    if (!sess.models?.length) return msg.reply('El agente no publica modelos para esta sesión.').catch(() => {});
    if (!arg) return msg.reply(formatModelList(sess)).catch(() => {});
    const resolved = resolveModel(sess, arg);
    if (resolved?.matches) {
      const lines = resolved.matches.map((m) => `\`${m.modelId}\` — ${m.name || m.modelId}`).join('\n');
      const more = resolved.total > resolved.matches.length ? `\n… y ${resolved.total - resolved.matches.length} más` : '';
      return msg.reply(clip(`Coincidencias para \`${arg}\`:\n${lines}${more}\nUsa el \`modelId\` exacto.`, 1900)).catch(() => {});
    }
    const value = resolved?.value;
    if (!value) return msg.reply(`No encontré \`${arg}\`. Usa \`!model\` para ver los ids.`).catch(() => {});
    try {
      await setSessionModel(sess, value);
      await msg.reply(`🧠 modelo → \`${sess.modelId}\``).catch(() => {});
    } catch (e) {
      await msg.reply(`Error: ${e.message}`).catch(() => {});
    }
  }

  // ---------- sesiones pasadas ----------

  async function listAllSessions(max = 100) {
    const out = [];
    let cursor;
    do {
      const res = await agent.listSessions(cursor);
      out.push(...(res?.sessions || []));
      cursor = res?.nextCursor || null;
    } while (cursor && out.length < max);
    return out.slice(0, max);
  }

  async function cmdSessions(msg, arg) {
    const n = Math.min(Math.max(parseInt(arg, 10) || 15, 1), 50);
    try {
      const all = await listAllSessions(100);
      const active = new Set([...sessions.values()].map((s) => s.acpSessionId).filter(Boolean));
      const lines = all.slice(0, n).map((s) => {
        const pin = active.has(s.sessionId) ? '📌 ' : '   ';
        const title = clip(s.title || path.basename(s.cwd || ''), 40);
        const when = s.updatedAt ? s.updatedAt.slice(0, 16).replace('T', ' ') : '';
        return `${pin}\`${s.sessionId}\` ${title} — ${when}`;
      });
      await msg.reply(
        `**Sesiones del agente** (${Math.min(n, all.length)} de ${all.length}${all.length >= 100 ? '+' : ''})\n${lines.join('\n') || '(ninguna)'}\n\n\`!resume <id>\` dentro de un hilo carga la sesión aquí.`,
      ).catch(() => {});
    } catch (e) {
      await msg.reply(`Error listando sesiones: ${e.message}`).catch(() => {});
    }
  }

  async function resumeSession(sess, sessionId, cwd) {
    // Igual que el camino needsLoad de ensureAcpSession, pero sin fallback a newSession.
    sess.renderer.beginSuppress();
    try {
      const res = await agent.loadSession(sessionId, cwd);
      const suppressed = await sess.renderer.endSuppressWhenQuiet();
      sess.acpSessionId = sessionId;
      sess.cwd = cwd;
      sess.needsLoad = false;
      applySessionMeta(sess, res);
      persistFile();
      await sess.renderer.system(
        `↩️ sesión \`${short(sessionId)}\` cargada (${suppressed} updates de historial omitidos)`,
      );
      return true;
    } catch (e) {
      sess.renderer.endSuppress();
      throw e;
    }
  }

  async function cmdResume(msg, sess, arg) {
    if (!arg) return msg.reply('Uso: `!resume <sessionId>` — mira `!sessions` para los ids.').catch(() => {});
    try {
      const all = await listAllSessions(200);
      const info = all.find((s) => s.sessionId === arg || s.sessionId.startsWith(arg));
      if (!info) return msg.reply(`No encontré ninguna sesión que empiece por \`${arg}\`.`).catch(() => {});
      if (info.sessionId === sess.acpSessionId && !sess.needsLoad) {
        return msg.reply('Este hilo ya está en esa sesión.').catch(() => {});
      }
      await resumeSession(sess, info.sessionId, info.cwd || sess.cwd);
      await msg.reply(`↩️ sesión \`${info.sessionId}\` cargada en este hilo (cwd: \`${info.cwd || sess.cwd}\`).`).catch(() => {});
    } catch (e) {
      await msg.reply(`Error cargando sesión: ${e.message}`).catch(() => {});
    }
  }

  // ---------- permisos ----------

  function permStyle(kind) {
    if (kind === 'allow_once' || kind === 'allow_always') return ButtonStyle.Success;
    if (kind === 'reject_once' || kind === 'reject_always') return ButtonStyle.Danger;
    return ButtonStyle.Secondary;
  }

  function describeToolCall(tc, sess) {
    // session/request_permission puede llegar con toolCall escueto; completamos
    // con la info que ya llegó por session/update (tool_call/tool_call_update).
    const known = sess?.renderer.toolCalls.get(tc?.toolCallId);
    const kind = tc?.kind || known?.kind || 'tool';
    const title = tc?.title || known?.title || '(sin título)';
    const lines = [`🔐 **Devin solicita permiso**`, '', `\`${kind}\` — ${clip(title, 200)}`];
    const locs = (tc?.locations || []).map((l) => l?.path).filter(Boolean);
    if (locs.length) lines.push('', `📁 ${locs.slice(0, 3).map((p) => `\`${clip(p, 120)}\``).join(', ')}`);
    const raw = tc?.rawInput;
    if (raw !== undefined && raw !== null) {
      const s = typeof raw === 'string' ? raw : JSON.stringify(raw);
      lines.push('', '```', clip(s, 600), '```');
    }
    return lines.join('\n');
  }

  function onPermissionRequest(params) {
    const sess = findSessionByAcp(params.sessionId);
    if (!sess) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    return new Promise((resolve) => {
      const key = `p${++permSeq}${Math.random().toString(36).slice(2, 6)}`;
      const entry = {
        key,
        sessionId: params.sessionId,
        threadId: sess.threadId,
        options: params.options || [],
        baseContent: describeToolCall(params.toolCall, sess),
        msg: null,
        settled: false,
        timer: null,
        resolve,
      };
      entry.timer = setTimeout(() => {
        settlePermission(key, { outcome: { outcome: 'cancelled' } }, '⌛ permiso expirado');
      }, config.permissionTimeoutMs);
      permissions.set(key, entry);
      void renderPermissionPrompt(entry).catch((e) => {
        log('[perm] render error:', e);
        settlePermission(key, { outcome: { outcome: 'cancelled' } }, '⚠️ error mostrando el permiso');
      });
    });
  }

  async function renderPermissionPrompt(entry) {
    const sess = sessions.get(entry.threadId);
    if (!sess) throw new Error('thread session gone');
    const options = entry.options.slice(0, 20);
    const rows = [];
    for (let i = 0; i < options.length; i += 5) {
      const row = new ActionRowBuilder();
      for (let j = i; j < Math.min(i + 5, options.length); j++) {
        const o = options[j];
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`dvp:${entry.key}:${j}`)
            .setLabel(clip(o.name || o.optionId, 80))
            .setStyle(permStyle(o.kind)),
        );
      }
      rows.push(row);
    }
    entry.msg = await sess.thread.send({
      content: entry.baseContent,
      components: rows,
    });
  }

  function settlePermission(key, response, note) {
    const e = permissions.get(key);
    if (!e || e.settled) return;
    e.settled = true;
    clearTimeout(e.timer);
    permissions.delete(key);
    e.resolve(response);
    if (e.msg) {
      const content = clip(`${e.baseContent}\n\n${note}`, 1990);
      e.msg.edit({ content, components: [] }).catch(() => {});
    }
  }

  function cancelPendingPermissions(sessionId, note) {
    for (const [k, e] of permissions) {
      if (!e.settled && (!sessionId || e.sessionId === sessionId)) {
        settlePermission(k, { outcome: { outcome: 'cancelled' } }, note);
      }
    }
  }

  async function onPermissionButton(interaction) {
    const m = PERM_ID_RE.exec(interaction.customId);
    if (!m) return;
    const entry = permissions.get(m[1]);
    if (!entry || entry.settled) {
      return interaction.reply({ content: 'Este permiso ya no está pendiente.', flags: EPHEMERAL }).catch(() => {});
    }
    if (!isAllowedUser(interaction.user.id)) {
      return interaction.reply({ content: 'No estás autorizado.', flags: EPHEMERAL }).catch(() => {});
    }
    const opt = entry.options[Number(m[2])];
    if (!opt) {
      return interaction.reply({ content: 'Opción inválida.', flags: EPHEMERAL }).catch(() => {});
    }
    const content = clip(`${entry.baseContent}\n\n✅ **${opt.name || opt.optionId}** — ${interaction.user.username}`, 1990);
    await interaction.update({ content, components: [] }).catch(async () => {
      await interaction.reply({ content: `✅ ${opt.name}`, flags: EPHEMERAL }).catch(() => {});
    });
    entry.settled = true;
    clearTimeout(entry.timer);
    permissions.delete(m[1]);
    entry.resolve({ outcome: { outcome: 'selected', optionId: opt.optionId } });
  }

  // ---------- eventos del agente / Discord ----------

  function onAgentUpdate(params) {
    if (params?.update) {
      try {
        const u = params.update;
        const entry = {
          ts: new Date().toISOString(),
          sessionId: params.sessionId,
          kind: u.sessionUpdate,
          len: u.content?.text?.length ?? u.title?.length ?? null,
          preview:
            u.content?.text != null
              ? String(u.content.text).slice(0, 40)
              : u.title != null
                ? String(u.title).slice(0, 40)
                : undefined,
        };
        fs.appendFileSync(
          path.join(config.dataDir, 'acp-debug.log'),
          JSON.stringify(entry) + '\n',
        );
      } catch {}
    }
    const sess = findSessionByAcp(params?.sessionId);
    if (sess && params?.update?.sessionUpdate === 'config_option_update') {
      applyConfigOptions(sess, params.update.configOptions);
      sess.renderer.setModeModel(sess.modeId, sess.modelId);
      persistFile();
    }
    sess?.renderer.onUpdate(params?.update);
  }

  function onAgentExit() {
    // Las sesiones ACP murieron con el proceso; la próxima use intenta loadSession.
    for (const s of sessions.values()) {
      if (s.acpSessionId) s.needsLoad = true;
    }
    cancelPendingPermissions(null, '🚫 el proceso de Devin se cerró');
    for (const s of sessions.values()) {
      void s.renderer.system('⚠️ el proceso de Devin se cerró; se reanudará la sesión en el próximo mensaje.').catch(() => {});
    }
  }

  async function handleMessage(msg) {
    if (msg.author.bot) return;
    const ch = msg.channel;
    if (!ch.isTextBased()) return;

    const isLobby = !ch.isThread() && lobbyChannels.has(ch.id);
    const isSessionThread = ch.isThread() && lobbyChannels.has(ch.parentId);
    if (!isLobby && !isSessionThread) return;
    if (!isAllowedUser(msg.author.id)) {
      log(`[discord] ignorado mensaje de usuario no autorizado dc:${msg.author.id}`);
      return;
    }

    if (msg.content.trim().startsWith('!')) {
      return handleCommand(msg, isSessionThread ? getSession(ch) : null);
    }
    if (isLobby) return startThreadSession(msg);
    return enqueuePrompt(ch, msg);
  }

  // ---------- arranque ----------

  async function resolveLobbyChannels() {
    let guild = config.guildId ? client.guilds.cache.get(config.guildId) : client.guilds.cache.first();
    if (!guild) throw new Error('El bot no está en ningún guild — invítalo primero.');
    for (const c of config.channels) {
      try {
        let ch = c.id ? await client.channels.fetch(c.id).catch(() => null) : null;
        if (!ch && c.name) {
          ch = guild.channels.cache.find((x) => x.type === 0 && x.name === c.name) || null;
        }
        if (!ch && c.name) {
          try {
            ch = await guild.channels.create({
              name: c.name,
              topic: 'Devin CLI — cada mensaje crea un hilo con una sesión independiente. !help para comandos.',
            });
            log(`[discord] canal #${c.name} creado`);
          } catch (e) {
            log(`[discord] no pude crear #${c.name}: ${e.message} — créalo a mano en Discord`);
          }
        }
        if (!ch || !ch.isTextBased()) {
          log(`[discord] ⚠️ canal ${c.name || c.id} no encontrado o no es de texto — ignorado`);
          continue;
        }
        lobbyChannels.set(ch.id, { name: ch.name, cwd: c.cwd });
        log(`[discord] canal #${ch.name} (${ch.id}) -> cwd ${c.cwd}`);
      } catch (e) {
        log(`[discord] error resolviendo canal ${c.name || c.id}: ${e.message}`);
      }
    }
    if (!lobbyChannels.size) throw new Error('Ningún canal de config.channels existe en el guild');
  }

  async function start() {
    client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    });

    client.on(Events.Error, (e) => console.error('[discord] client error:', e));
    client.on(Events.Warn, (w) => console.warn('[discord] warn:', w));

    client.once(Events.ClientReady, async (c) => {
      log(`[discord] conectado como ${c.user.tag}`);
      if (config.allowedUserIds.length === 0) {
        console.warn('[discord] ⚠️ ALLOWED_USER_IDS vacío — NADIE podrá usar el bot (fail-closed)');
      }
      try {
        await resolveLobbyChannels();
        ensureScheduler().start();
        startTaskControl();
        log(`[discord] listo — ${lobbyChannels.size} canal(es) vigilado(s)`);
      } catch (e) {
        console.error('[discord] no se pudieron resolver los canales:', e.message);
      }
    });

    client.on(Events.MessageCreate, (msg) => {
      handleMessage(msg).catch((e) => console.error('[discord] handleMessage error:', e));
    });

    client.on(Events.InteractionCreate, (i) => {
      if (i.isButton() && PERM_ID_RE.test(i.customId)) {
        onPermissionButton(i).catch((e) => console.error('[perm] button error:', e));
      }
    });

    await client.login(config.discordToken);
  }

  return {
    setAgent(a) {
      agent = a;
    },
    onAgentUpdate,
    onPermissionRequest,
    onAgentExit,
    start,
    stop() {
      scheduler?.stop();
      taskControlServer?.close();
      taskControlServer = null;
    },
    get scheduler() {
      return scheduler;
    },
    sessions,
  };
}
