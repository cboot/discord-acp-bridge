// Renderiza las session/update de ACP en un hilo de Discord:
// - texto del agente en un mensaje "vivo" que se edita (chunking a 1900 chars)
// - actividad de tools/plan/modo en un mensaje de estado editado in-place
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

export class ThreadRenderer {
  constructor(channel) {
    this.channel = channel;
    this.pendingText = '';
    this.curSeg = '';
    this.liveMsg = null;
    this.flushTimer = null;
    this.flushing = false;
    this.flushAgain = false;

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
  }

  // ---- updates entrantes ----

  onUpdate(update) {
    if (this.suppressDepth > 0) {
      this.suppressedCount++;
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
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, config.editIntervalMs);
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

  async #flushOnce() {
    let text = this.pendingText;
    this.pendingText = '';
    if (!text && !this.curSeg) return;

    while (text) {
      const room = MAX_MSG - this.curSeg.length;
      if (room <= 0) {
        this.curSeg = '';
        this.liveMsg = null; // el mensaje anterior queda congelado
        continue;
      }
      let take = text.slice(0, room);
      // cortar en el último salto de línea si queda razonablemente cerca del límite
      if (take.length === room && text.length > room) {
        const nl = take.lastIndexOf('\n');
        if (nl > room * 0.6) take = take.slice(0, nl + 1);
      }
      this.curSeg += take;
      text = text.slice(take.length);
      if (this.curSeg.length >= MAX_MSG) {
        await this.#upsertLive();
        this.curSeg = '';
        this.liveMsg = null;
      }
    }
    if (this.curSeg) await this.#upsertLive();
  }

  async #upsertLive() {
    const content = this.curSeg;
    if (!content) return;
    try {
      if (this.liveMsg) {
        if ((this.liveMsg.content || '') !== content) await this.liveMsg.edit(content);
      } else {
        this.liveMsg = await this.channel.send(content);
      }
    } catch (e) {
      console.error('[renderer] error enviando/edited texto:', e.message);
      this.liveMsg = null;
      this.curSeg = '';
      this.pendingText = '';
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

  beginSuppress() {
    this.suppressDepth++;
    this.suppressedCount = 0;
  }

  endSuppress() {
    this.suppressDepth = Math.max(0, this.suppressDepth - 1);
    return this.suppressedCount;
  }
}
