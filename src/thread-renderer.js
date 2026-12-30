// Renderiza las session/update de ACP en un hilo de Discord:
// - texto del agente en un mensaje "vivo" que se edita (chunking a 1900 chars)
// - actividad de tools/plan/modo en un mensaje de estado editado in-place
//
// INVARIANTE: nunca se descarta texto del agente. `pendingText`/`curSeg` solo
// se consumen tras una escritura confirmada en Discord; los fallos reintentan.
import { AttachmentBuilder } from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const MAX_MSG = 1900;
const MAX_TOOL_LINES = 6;
const TOOL_KEEP = 40;

const KIND_EMOJI = {
  read: '📖',
  edit: '✏️',
  delete: '🗑️',
  move: '↪️',
  search: '🔎',
  execute: '▶️',
  think: '💭',
  fetch: '🌐',
  switch_mode: '🔀',
  other: '🛠️',
};
const STATUS_ICON = {
  pending: '⏳',
  in_progress: '🔄',
  completed: '✅',
  failed: '❌',
};

function clip(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const MUTATING_KINDS = new Set(['edit', 'delete', 'move']);
const WRITE_TITLE_RE = /\b(?:wrote|edited|created|deleted|moved|renamed|updated|saved|applied|patched)\s+[`'"]?([^\s`'"]+)/i;

function pathLooksFile(p) {
  return typeof p === 'string' && p.length > 1 && !/^https?:\/\//i.test(p) &&
    (p.includes('/') || p.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(p));
}
function addPath(set, p) {
  if (pathLooksFile(p)) set.add(p);
}
function pathsFromRawInput(raw, set) {
  if (raw == null) return;
  if (typeof raw === 'string') return addPath(set, raw);
  if (Array.isArray(raw)) return raw.forEach((x) => pathsFromRawInput(x, set));
  if (typeof raw !== 'object') return;
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file', 'targetPath', 'notebook_path']) {
    pathsFromRawInput(raw[key], set);
  }
}
function extractToolPaths(u) {
  const paths = new Set();
  let hasDiff = false;
  for (const loc of u.locations || []) addPath(paths, loc?.path);
  for (const c of u.content || []) {
    if (c?.type === 'diff') {
      hasDiff = true;
      addPath(paths, c.path);
      addPath(paths, c.uri);
    }
  }
  pathsFromRawInput(u.rawInput, paths);
  if (!paths.size) {
    const m = WRITE_TITLE_RE.exec(u.title || '');
    if (m) addPath(paths, m[1]);
  }
  return { paths, hasDiff };
}
function relPath(cwd, p) {
  if (!cwd) return p;
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '');
  const c = norm(cwd).toLowerCase();
  const f = norm(p);
  return f.toLowerCase().startsWith(c + '/') ? f.slice(c.length + 1) : p;
}

const IMAGE_MIME_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
};
const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;

function imageFromContent(c) {
  if (c?.type === 'image' && typeof c.data === 'string' && c.data) {
    return { data: c.data, mimeType: c.mimeType || 'image/png', uri: c.uri || null };
  }
  if (c?.type === 'resource') {
    const r = c.resource;
    if (r && typeof r.blob === 'string' && r.blob && String(r.mimeType || '').startsWith('image/')) {
      return { data: r.blob, mimeType: r.mimeType, uri: r.uri || null };
    }
  }
  return null;
}

async function imageAttachmentsFor(files, limit = 5) {
  const attachments = [];
  for (const f of files) {
    if (attachments.length >= limit) break;
    const abs = f.abs || f.path;
    if (!abs || !IMAGE_FILE_RE.test(abs)) continue;
    try {
      const st = await fs.promises.stat(abs);
      if (!st.isFile() || !st.size || st.size > config.maxImageBytes) continue;
      const buf = await fs.promises.readFile(abs);
      attachments.push(new AttachmentBuilder(buf, { name: path.basename(abs) }));
    } catch {}
  }
  return attachments;
}

export class ThreadRenderer {
  constructor(channel) {
    this.channel = channel;

    // ---- pipeline de texto del agente ----
    this.pendingText = '';   // chunks recibidos, aun no volcados a curSeg
    this.curSeg = '';        // backlog confirmado por recibir (nunca se borra)
    this.liveContent = '';   // contenido que DEBE tener el mensaje vivo (<=1900)
    this.liveMsg = null;     // mensaje Discord del segmento actual
    this.liveLen = 0;        // longitud confirmada de liveContent
    this.flushTimer = null;
    this.flushing = false;
    this.flushAgain = false;
    this.sendFailCount = 0;

    // ---- mensaje de estado (actividad) ----
    this.statusMsg = null;
    this.statusTimer = null;
    this.statusFlushing = false;
    this.statusDirty = false;

    this.toolCalls = new Map(); // toolCallId -> {title, kind, status}
    this.turnFileTools = new Map(); // toolCallId -> {kind,status,title,paths:Set}
    this.turnReadImages = new Map(); // toolCallId -> {status,paths:Set}
    this.wantImages = false;
    this.imageQueue = Promise.resolve();
    this.imageSeq = 0;
    this.plan = null; // {done, total}
    this.modeId = null;
    this.modelId = null;
    this.turnActive = false;

    this.suppressDepth = 0;
    this.suppressedCount = 0;
    this.suppressLastActivity = 0;
  }

  // ---- updates entrantes ----

  onUpdate(update) {
    if (this.suppressDepth > 0) {
      this.suppressedCount++;
      this.suppressLastActivity = Date.now();
      return;
    }
    switch (update?.sessionUpdate) {
      case 'agent_message_chunk': {
        const c = update.content;
        if (c?.type === 'text' && c.text) this.appendText(c.text);
        else if (c) this.#queueImage(c);
        break;
      }
      case 'tool_call':
        this.upsertTool(update);
        break;
      case 'tool_call_update':
        this.upsertTool(update);
        break;
      case 'plan':
        this.onPlan(update);
        break;
      case 'current_mode_update':
        if (update.currentModeId) {
          this.modeId = update.currentModeId;
          this.scheduleStatus();
        }
        break;
      default:
        break;
    }
  }

  upsertTool(u) {
    const id = u.toolCallId;
    if (!id) return;
    const prev = this.toolCalls.get(id) || {};
    const next = {
      title: u.title ?? prev.title ?? '(tool)',
      kind: u.kind ?? prev.kind ?? 'other',
      status: u.status ?? prev.status ?? 'pending',
    };
    this.toolCalls.delete(id);
    this.toolCalls.set(id, next);
    if (this.toolCalls.size > TOOL_KEEP) {
      const oldest = this.toolCalls.keys().next().value;
      this.toolCalls.delete(oldest);
    }
    this.#noteTurnFileTool(u, next);
    this.#noteReadImageTool(u, next);
    this.scheduleStatus();
  }

  #noteTurnFileTool(u, next) {
    const id = u.toolCallId;
    if (!id) return;
    const { paths, hasDiff } = extractToolPaths(u);
    const kind = next.kind || 'other';
    const title = next.title || u.title || '(tool)';
    const mutating = MUTATING_KINDS.has(kind) || hasDiff || WRITE_TITLE_RE.test(title);
    if (!mutating) return;
    const prev = this.turnFileTools.get(id) || { paths: new Set() };
    for (const p of paths) prev.paths.add(p);
    prev.kind = kind;
    prev.status = next.status || prev.status || 'pending';
    prev.title = title;
    this.turnFileTools.delete(id);
    this.turnFileTools.set(id, prev);
    if (this.turnFileTools.size > 300) {
      const oldest = this.turnFileTools.keys().next().value;
      this.turnFileTools.delete(oldest);
    }
  }

  #noteReadImageTool(u, next) {
    const id = u.toolCallId;
    if (!id || (next.kind || 'other') !== 'read') return;
    let hasImageContent = false;
    for (const item of u.content || []) {
      const inner = item?.type === 'content' ? item.content : null;
      if (inner && imageFromContent(inner)) {
        hasImageContent = true;
        if (this.wantImages) this.#queueImage(inner);
      }
    }
    const { paths } = extractToolPaths(u);
    const prev = this.turnReadImages.get(id) || { paths: new Set() };
    for (const p of paths) if (IMAGE_FILE_RE.test(p)) prev.paths.add(p);
    prev.status = next.status || prev.status || 'pending';
    prev.hasImageContent = prev.hasImageContent || hasImageContent;
    this.turnReadImages.delete(id);
    this.turnReadImages.set(id, prev);
    if (this.turnReadImages.size > 100) {
      const oldest = this.turnReadImages.keys().next().value;
      this.turnReadImages.delete(oldest);
    }
  }

  #queueImage(c) {
    const img = imageFromContent(c);
    if (!img) return;
    this.imageQueue = this.imageQueue.then(() => this.#sendImage(img));
  }

  async #sendImage(img) {
    try {
      await this.flush();
      while (this.flushing) await sleep(10);
      this.#sealLiveSegment();
      let data = String(img.data || '');
      if (data.startsWith('data:')) data = data.slice(data.indexOf(',') + 1);
      const buf = Buffer.from(data, 'base64');
      if (!buf.length) throw new Error('imagen vacía');
      if (buf.length > config.maxImageBytes) {
        throw new Error(`imagen > ${Math.round(config.maxImageBytes / 1024 / 1024)} MB`);
      }
      const mime = String(img.mimeType || 'image/png').toLowerCase();
      const ext = IMAGE_MIME_EXT[mime] || mime.split('/')[1]?.replace(/[^a-z0-9]/g, '') || 'png';
      const name = `devin-image-${Date.now()}-${++this.imageSeq}.${ext}`;
      await this.channel.send({ files: [new AttachmentBuilder(buf, { name })] });
    } catch (e) {
      console.error('[renderer] error imagen:', e.message);
      this.appendText(`\n[imagen omitida: ${clip(e.message, 120)}]`);
      this.scheduleFlush();
    }
  }

  onPlan(plan) {
    const entries = plan?.entries || [];
    const done = entries.filter((e) => e.status === 'completed').length;
    this.plan = { done, total: entries.length };
    this.scheduleStatus();
  }

  setModeModel(modeId, modelId) {
    if (modeId) this.modeId = modeId;
    if (modelId) this.modelId = modelId;
    this.scheduleStatus();
  }

  // ---- texto del agente ----

  appendText(t) {
    this.pendingText += t;
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    const delay = this.sendFailCount > 0 ? Math.min(1500 * this.sendFailCount, 10000) : config.editIntervalMs;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
  }

  async flush() {
    if (this.flushing) {
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    try {
      do {
        this.flushAgain = false;
        await this.#flushOnce();
      } while (this.flushAgain);
    } finally {
      this.flushing = false;
    }
  }

  // Vuelca pendingText -> curSeg y drena curSeg a Discord en mensajes <=MAX_MSG.
  // curSeg solo decrece tras escritura confirmada; si Discord falla, se reintenta.
  async #flushOnce() {
    if (this.pendingText) {
      this.curSeg += this.pendingText;
      this.pendingText = '';
    }

    while (this.curSeg.length > 0) {
      // Si el mensaje vivo está lleno, lo sellamos y abrimos otro.
      if (this.liveLen >= MAX_MSG) {
        this.liveMsg = null;
        this.liveContent = '';
        this.liveLen = 0;
        continue;
      }
      const room = MAX_MSG - this.liveLen;
      let take = this.curSeg.slice(0, room);
      // Preferir cortar en el último salto de línea si queda cerca del límite.
      if (take.length === room && this.curSeg.length > room) {
        const nl = take.lastIndexOf('\n');
        if (nl > room * 0.6) take = take.slice(0, nl + 1);
      }
      if (!take) take = this.curSeg.slice(0, 1); // paranoia: take vacío

      // Añadir `take` al contenido vivo y confirmar en Discord.
      const newContent = this.liveContent + take;
      const ok = await this.#writeLive(newContent);
      if (!ok) break; // reintento programado; curSeg/pendiente intactos
      this.curSeg = this.curSeg.slice(take.length);
      this.liveContent = newContent;
      this.liveLen = newContent.length;
    }
  }

  // Escribe liveContent en Discord: edita el mensaje vivo o crea uno nuevo.
  // Devuelve false sin tocar el backlog si falla (se reintentará).
  async #writeLive(content) {
    try {
      if (this.liveMsg) {
        if ((this.liveMsg.content || '') !== content) await this.liveMsg.edit(content);
      } else {
        this.liveMsg = await this.channel.send(content);
      }
      this.sendFailCount = 0;
      return true;
    } catch (e) {
      this.sendFailCount++;
      console.error(`[renderer] error Discord (${this.sendFailCount}x): ${e.message}`);
      // Si el edit falla el mensaje puede estar viejo/inalcanzable: la próxima
      // escritura lo recrea con el contenido completo (nada se pierde).
      this.liveMsg = null;
      return false;
    }
  }

  // ---- estado / actividad ----

  scheduleStatus() {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      void this.flushStatus();
    }, config.statusIntervalMs);
  }

  statusText() {
    const lines = [];
    if (this.turnActive) lines.push('🟢 trabajando…');
    const tools = [...this.toolCalls.values()].slice(-MAX_TOOL_LINES);
    for (const t of tools) {
      const icon = KIND_EMOJI[t.kind] || '🛠️';
      const st = STATUS_ICON[t.status] || '⏳';
      lines.push(`${icon} ${st} \`${t.kind}\` — ${clip(t.title, 90)}`);
    }
    const extras = [];
    if (this.plan) extras.push(`📋 plan ${this.plan.done}/${this.plan.total}`);
    if (this.modeId) extras.push(`🎛️ ${this.modeId}`);
    if (this.modelId) extras.push(`🧠 ${clip(this.modelId, 40)}`);
    if (extras.length) lines.push(extras.join(' · '));
    return lines.length ? `⚙️ **actividad**\n${lines.join('\n')}` : '';
  }

  async flushStatus() {
    if (this.statusFlushing) {
      this.statusDirty = true;
      return;
    }
    this.statusFlushing = true;
    try {
      do {
        this.statusDirty = false;
        const text = this.statusText();
        if (!text) continue;
        try {
          if (this.statusMsg) {
            if ((this.statusMsg.content || '') !== text) await this.statusMsg.edit(text);
          } else {
            this.statusMsg = await this.channel.send(text);
          }
        } catch (e) {
          console.error('[renderer] error en status:', e.message);
          this.statusMsg = null;
        }
      } while (this.statusDirty);
    } finally {
      this.statusFlushing = false;
    }
  }

  // ---- mensajes de sistema / fin de turno ----

  async system(text) {
    try {
      await this.channel.send(clip(text, MAX_MSG));
    } catch (e) {
      console.error('[renderer] error system:', e.message);
    }
  }

  async error(text) {
    await this.system(`⚠️ ${text}`);
  }

  drainTurnFiles(cwd) {
    const out = new Map();
    for (const t of this.turnFileTools.values()) {
      if (t.status === 'failed' || !t.paths?.size) continue;
      for (const p of t.paths) {
        const rel = relPath(cwd, p);
        const abs = path.isAbsolute(p) ? p : (cwd ? path.resolve(cwd, p) : p);
        out.set(rel, { path: rel, abs, kind: t.kind, status: t.status });
      }
    }
    this.turnFileTools.clear();
    return [...out.values()];
  }

  async editedFilesSummary(cwd) {
    const files = this.drainTurnFiles(cwd);
    if (!files.length) return;
    const lines = files.slice(0, 30).map((f) => `${KIND_EMOJI[f.kind] || '🛠️'} \`${clip(f.path, 160)}\``);
    const more = files.length > 30 ? `\n… y ${files.length - 30} más` : '';
    await this.system(`📄 ficheros tocados en este turno:\n${lines.join('\n')}${more}`);
    await this.#sendEditedImages(files);
  }

  drainReadImages(cwd) {
    const out = new Map();
    for (const t of this.turnReadImages.values()) {
      if (t.status === 'failed' || t.hasImageContent || !t.paths?.size) continue;
      for (const p of t.paths) {
        const abs = path.isAbsolute(p) ? p : (cwd ? path.resolve(cwd, p) : p);
        out.set(abs, { abs, path: relPath(cwd, p) });
      }
    }
    this.turnReadImages.clear();
    return [...out.values()];
  }

  async sendReadImages(cwd) {
    const files = this.drainReadImages(cwd);
    const want = this.wantImages;
    this.wantImages = false;
    if (!want || !files.length) return;
    const attachments = await imageAttachmentsFor(files);
    if (!attachments.length) return;
    try {
      await this.channel.send({ files: attachments });
    } catch (e) {
      console.error('[renderer] error enviando imágenes leídas:', e.message);
    }
  }

  async #sendEditedImages(files) {
    const attachments = await imageAttachmentsFor(files);
    if (!attachments.length) return;
    try {
      await this.channel.send({ files: attachments });
    } catch (e) {
      console.error('[renderer] error enviando imágenes editadas:', e.message);
    }
  }

  async endTurn(stopReason) {
    this.turnActive = false;
    // Gracia para recoger chunks tardíos del agente antes del flush final:
    // session/update no lleva id de turno y llegar después del prompt() es
    // posible; sin esto se colarían en el buffer del siguiente turno.
    await sleep(400);
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
    await this.flushStatus();
    await this.imageQueue;
    if (stopReason && stopReason !== 'end_turn' && stopReason !== 'cancelled') {
      await this.system(`⏹️ turno terminado: \`${stopReason}\``);
    }
  }

  // Cierra el segmento de texto actual: la próxima respuesta del agente
  // empieza en un mensaje nuevo en vez de rellenar el hueco del anterior
  // (liveContent/liveMsg sobreviven entre turnos y llegan a 1900 chars,
  // lo que hacía que el principio de cada respuesta quedara "escondido"
  // dentro del mensaje del turno previo).
  #sealLiveSegment() {
    this.liveMsg = null;
    this.liveContent = '';
    this.liveLen = 0;
  }

  sealSegment() {
    this.#sealLiveSegment();
    this.turnFileTools.clear();
    this.turnReadImages.clear();
  }

  beginSuppress() {
    this.suppressDepth++;
    this.suppressedCount = 0;
    this.suppressLastActivity = Date.now();
  }

  endSuppress() {
    this.suppressDepth = Math.max(0, this.suppressDepth - 1);
    return this.suppressedCount;
  }

  // session/load re-emite el historial de forma ASÍNCRONA: las notificaciones
  // pueden seguir llegando después de que loadSession resuelva. Esperar a que
  // dejen de llegar updates (periodo de silencio) antes de reactivar el render,
  // si no el historial filtrado se mezcla con la respuesta nueva.
  async endSuppressWhenQuiet(quietMs = 500, timeoutMs = 5000) {
    if (this.suppressDepth === 0) return this.suppressedCount;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (Date.now() - this.suppressLastActivity >= quietMs) break;
      await sleep(50);
    }
    return this.endSuppress();
  }
}
