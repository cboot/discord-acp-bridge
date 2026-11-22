// Renderiza las session/update de ACP en un hilo de Discord:
// - texto del agente en un mensaje "vivo" que se edita (chunking a 1900 chars)
// - actividad de tools/plan/modo en un mensaje de estado editado in-place
//
// INVARIANTE: nunca se descarta texto del agente. `pendingText`/`curSeg` solo
// se consumen tras una escritura confirmada en Discord; los fallos reintentan.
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
    this.scheduleStatus();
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
    if (stopReason && stopReason !== 'end_turn' && stopReason !== 'cancelled') {
      await this.system(`⏹️ turno terminado: \`${stopReason}\``);
    }
  }

  // Cierra el segmento de texto actual: la próxima respuesta del agente
  // empieza en un mensaje nuevo en vez de rellenar el hueco del anterior
  // (liveContent/liveMsg sobreviven entre turnos y llegan a 1900 chars,
  // lo que hacía que el principio de cada respuesta quedara "escondido"
  // dentro del mensaje del turno previo).
  sealSegment() {
    this.liveMsg = null;
    this.liveContent = '';
    this.liveLen = 0;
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
