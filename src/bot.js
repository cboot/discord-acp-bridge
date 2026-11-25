// Bot de Discord -> `devin acp`.
// - Canales vigilados (channels.json): cada mensaje de nivel superior crea
//   un hilo = una sesion ACP en el cwd configurado para ese canal/proyecto.
// - Dentro del hilo: los mensajes se envian como prompts; updates fluyen de vuelta.
// - session/request_permission -> botones Aprobar/Rechazar en el hilo.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { config, isAllowedUser } from './config.js';
import { ThreadRenderer } from './thread-renderer.js';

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

export function createBotRuntime() {
  let agent = null;
  let client = null;
  // channelId -> { name, cwd } — cada canal vigilado es un proyecto distinto
  const lobbyChannels = new Map();

  const sessions = new Map(); // threadId -> session
  const persisted = loadPersisted();
  const permissions = new Map(); // key -> pending permission
  let permSeq = 0;

  // ---------- persistencia threadId -> sesion ACP ----------

  function persistFile() {
    const out = {};
    for (const [tid, s] of sessions) {
      if (s.acpSessionId) {
        out[tid] = { acpSessionId: s.acpSessionId, cwd: s.cwd, modeId: s.modeId, modelId: s.modelId };
      }
    }
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      fs.writeFileSync(path.join(config.dataDir, 'threads.json'), JSON.stringify(out, null, 2));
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
      modes: null,
      models: null,
      busy: false,
      needsLoad: !!p?.acpSessionId,
      queue: [],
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

  function applySessionMeta(s, res) {
    if (res?.modes) {
      s.modes = res.modes.availableModes || null;
      if (res.modes.currentModeId) s.modeId = res.modes.currentModeId;
    }
    if (res?.models) {
      s.models = res.models.availableModels || null;
      if (res.models.currentModelId) s.modelId = res.models.currentModelId;
    }
    s.renderer.setModeModel(s.modeId, s.modelId);
  }

  async function ensureAcpSession(s) {
    if (s.acpSessionId && !s.needsLoad) return s.acpSessionId;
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
        if (isImage) {
          imageBlocks.push({ type: 'image', data: buf.toString('base64'), mimeType: att.contentType });
        } else if (isText && buf.length < 200 * 1024) {
          // Adjuntos de texto (p.ej. mensaje largo convertido a .txt por Discord):
          // ir directo al prompt en vez de obligar al agente a leer el fichero.
          const body = buf.toString('utf8').slice(0, 100 * 1024);
          textParts.push(`[contenido de ${name}]:\n${body}`);
        } else if (saved < 5) {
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

  async function runPrompt(s, blocks) {
    s.busy = true;
    s.renderer.turnActive = true;
    s.renderer.sealSegment();
    try {
      const sessionId = await ensureAcpSession(s);
      log(`[prompt] ${s.threadId} -> ${sessionId} (${blocks.length} bloques)`);
      const res = await agent.prompt(sessionId, blocks);
      log(`[prompt] ${sessionId} fin: ${res?.stopReason}`);
      await s.renderer.endTurn(res?.stopReason);
    } catch (e) {
      const msg = e?.message || String(e);
      log(`[prompt] error session=${s.acpSessionId}:`, e);
      await s.renderer.error(`prompt falló: ${clip(msg, 400)}`);
      if (/session|unknown|invalid|not found|load/i.test(msg)) s.needsLoad = true;
    } finally {
      s.busy = false;
      s.renderer.turnActive = false;
      const next = s.queue.shift();
      if (next) void runPrompt(s, next);
    }
  }

  async function enqueuePrompt(thread, msg) {
    const s = getSession(thread);
    const blocks = await buildBlocks(msg);
    if (!blocks.length) {
      await msg.reply('No encontré contenido en el mensaje (texto, imagen o adjunto).').catch(() => {});
      return;
    }
    if (s.busy) {
      s.queue.push(blocks);
      await msg.react('⌛').catch(() => {});
      return;
    }
    await runPrompt(s, blocks);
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

  // ---------- comandos ----------

  const NEEDS_SESSION = new Set(['new', 'cancel', 'cwd', 'mode', 'model', 'resume']);

  async function handleCommand(msg, sess) {
    const argv = msg.content.trim().split(/\s+/);
    const cmd = argv[0].slice(1).toLowerCase();
    const args = argv.slice(1);

    if (cmd === 'help') return replyHelp(msg);
    if (cmd === 'status') return cmdStatus(msg, sess);
    if (cmd === 'sessions') return cmdSessions(msg, args[0]);
    if (!NEEDS_SESSION.has(cmd)) return msg.reply('Comando desconocido — `!help`').catch(() => {});
    if (!sess) return msg.reply('Este comando solo funciona dentro de un hilo de sesión.').catch(() => {});
    if (sess.busy && cmd !== 'cancel') {
      return msg.reply('⏳ Hay un turno en curso — usa `!cancel` primero.').catch(() => {});
    }

    switch (cmd) {
      case 'new':
        return cmdNewSession(msg, sess);
      case 'cancel':
        return cmdCancel(msg, sess);
      case 'cwd':
        return cmdCwd(msg, sess, args.join(' '));
      case 'mode':
        return cmdMode(msg, sess, args[0]);
      case 'model':
        return cmdModel(msg, sess, args[0]);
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
        '`!status` — estado de la sesión',
        '`!cwd <ruta>` — cambia el directorio de trabajo (reinicia la sesión)',
        '`!mode` / `!mode <id>` — ver o cambiar el modo del agente',
        '`!model` / `!model <id>` — ver o cambiar el modelo',
        '`!sessions [n]` — listar sesiones pasadas del agente',
        '`!resume <id>` — cargar una sesión pasada en este hilo',
        '',
        'Cada mensaje nuevo en un canal vigilado crea un **hilo = sesión Devin** en el proyecto de ese canal. `!help` también funciona aquí.',
      ].join('\n'),
    ).catch(() => {});
  }

  async function cmdStatus(msg, sess) {
    if (!sess) {
      await msg.reply(
        `🤖 agente ACP: ${agent?.running ? 'en marcha' : 'parado'} · sesiones activas: ${sessions.size}`,
      ).catch(() => {});
      return;
    }
    await msg.reply(
      [
        `Sesión \`${short(sess.acpSessionId)}\``,
        `cwd: \`${sess.cwd}\``,
        `mode: \`${sess.modeId ?? '?'}\` · model: \`${sess.modelId ?? '?'}\``,
        `estado: ${sess.busy ? '🟢 trabajando' : 'en espera'}${sess.queue.length ? ` · ${sess.queue.length} en cola` : ''}`,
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
    if (!sess.models?.length) return 'El agente no publica modelos para esta sesión.';
    return sess.models
      .map((m) => `${m.modelId === sess.modelId ? '★' : '·'} \`${m.modelId}\` — ${m.name || m.modelId}`)
      .join('\n');
  }

  async function cmdModel(msg, sess, arg) {
    if (!sess.acpSessionId) return msg.reply('Primero manda un mensaje para crear la sesión.').catch(() => {});
    if (!arg) return msg.reply(`**Modelos**\n${formatModelList(sess)}`).catch(() => {});
    try {
      await agent.setModel(sess.acpSessionId, arg);
      sess.modelId = arg;
      sess.renderer.setModeModel(sess.modeId, arg);
      persistFile();
      await msg.reply(`🧠 modelo → \`${arg}\``).catch(() => {});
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
    sessions,
  };
}
