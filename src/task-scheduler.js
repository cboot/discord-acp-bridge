import fs from 'node:fs';
import path from 'node:path';
import { CronExpressionParser } from 'cron-parser';

function clip(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function isDateValid(d) {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

export function normalizeTaskThreadName(value) {
  const name = String(value || '').trim();
  if (!name) return null;
  if (name.length > 100) throw new Error('el nombre del hilo supera 100 caracteres');
  return name;
}

export class TaskScheduler {
  constructor({
    file,
    runner,
    logger = () => {},
    intervalMs = 30_000,
    maxConcurrent = 2,
  }) {
    this.file = file;
    this.runner = runner;
    this.logger = logger;
    this.intervalMs = intervalMs;
    this.maxConcurrent = Math.max(1, maxConcurrent || 1);
    this.tasks = [];
    this.running = new Set();
    this.timer = null;
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) {
        this.tasks = [];
        return;
      }
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : raw.tasks;
      this.tasks = Array.isArray(arr) ? arr : [];
    } catch (e) {
      this.logger(`[tasks] no se pudo leer ${this.file}: ${e.message}`);
      this.tasks = [];
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks: this.tasks }, null, 2));
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.logger(`[tasks] no se pudo guardar ${this.file}: ${e.message}`);
    }
  }

  start() {
    if (this.timer) return;
    this.load();
    for (const t of this.tasks) {
      if (t.runState === 'running') t.runState = 'idle';
      if (t.enabled && t.nextRunAt == null) {
        try {
          t.nextRunAt = this.computeNextRun(t, new Date());
        } catch (e) {
          t.enabled = false;
          t.lastError = `schedule inválido: ${e.message}`;
        }
      }
    }
    this.save();
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.logger(`[tasks] tick error: ${e.message}`));
    }, this.intervalMs);
    this.timer.unref?.();
    void this.tick().catch((e) => this.logger(`[tasks] tick error: ${e.message}`));
    this.logger(`[tasks] scheduler activo (${this.tasks.length} tareas, intervalo ${this.intervalMs}ms)`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list() {
    return [...this.tasks].sort((a, b) => String(a.nextRunAt || '9999').localeCompare(String(b.nextRunAt || '9999')));
  }

  find(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    const exact = this.tasks.find((t) => t.id.toLowerCase() === q);
    if (exact) return exact;
    const matches = this.tasks.filter((t) => t.id.toLowerCase().startsWith(q) || String(t.title || '').toLowerCase().includes(q));
    return matches.length === 1 ? matches[0] : null;
  }

  add(input) {
    const task = this.normalize(input);
    this.tasks.push(task);
    this.save();
    return task;
  }

  remove(query) {
    const task = this.find(query);
    if (!task) return null;
    this.tasks = this.tasks.filter((t) => t !== task);
    this.save();
    return task;
  }

  pause(query) {
    const task = this.find(query);
    if (!task) return null;
    task.enabled = false;
    this.save();
    return task;
  }

  resume(query) {
    const task = this.find(query);
    if (!task) return null;
    task.enabled = true;
    task.nextRunAt = this.computeNextRun(task, new Date());
    this.save();
    return task;
  }

  runNow(query) {
    const task = this.find(query);
    if (!task) throw new Error('tarea no encontrada');
    if (this.running.has(task.id)) throw new Error('la tarea ya está ejecutándose');
    const promise = this.execute(task, { manual: true });
    return { task, promise };
  }

  newId() {
    return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  normalize(input) {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new Error('el prompt no puede estar vacío');
    if (!input.channelId) throw new Error('falta channelId');
    if (!input.cwd) throw new Error('falta cwd');

    const schedule = this.normalizeSchedule(input.schedule || {});
    const now = new Date();
    const task = {
      id: this.newId(),
      title: clip(input.title || prompt.split('\n')[0], 70),
      prompt,
      channelId: input.channelId,
      channelName: input.channelName || null,
      cwd: input.cwd,
      mode: input.mode || 'smart',
      model: input.model || null,
      threadName: normalizeTaskThreadName(input.threadName),
      schedule,
      enabled: input.enabled !== false,
      runState: 'idle',
      runCount: 0,
      createdAt: now.toISOString(),
      createdBy: input.createdBy || null,
      lastRunAt: null,
      lastRunStatus: null,
      lastError: null,
      lastThreadId: null,
      lastAcpSessionId: null,
      nextRunAt: null,
    };
    task.nextRunAt = task.enabled ? this.computeNextRun(task, now) : null;
    return task;
  }

  normalizeSchedule(schedule) {
    if (schedule.type === 'at') {
      const at = new Date(schedule.at);
      if (!isDateValid(at)) throw new Error(`fecha inválida: ${schedule.at}`);
      return { type: 'at', at: at.toISOString() };
    }
    if (schedule.type === 'cron') {
      const cron = String(schedule.cron || '').trim();
      if (!cron) throw new Error('cron vacío');
      const timezone = schedule.timezone || null;
      CronExpressionParser.parse(cron, timezone ? { tz: timezone } : {});
      return { type: 'cron', cron, timezone };
    }
    throw new Error('schedule.type debe ser "at" o "cron"');
  }

  computeNextRun(task, from = new Date()) {
    if (!task?.schedule) return null;
    if (task.schedule.type === 'at') {
      const at = new Date(task.schedule.at);
      return isDateValid(at) ? at.toISOString() : null;
    }
    const options = { currentDate: from };
    if (task.schedule.timezone) options.tz = task.schedule.timezone;
    return CronExpressionParser.parse(task.schedule.cron, options).next().toDate().toISOString();
  }

  async tick() {
    const now = Date.now();
    for (const task of this.list()) {
      if (this.running.size >= this.maxConcurrent) break;
      if (!task.enabled || task.runState === 'running' || !task.nextRunAt) continue;
      if (Date.parse(task.nextRunAt) > now) continue;
      void this.execute(task, { manual: false });
    }
  }

  async execute(task, { manual = false } = {}) {
    if (this.running.has(task.id)) return { skipped: true, task };
    this.running.add(task.id);
    const started = new Date();
    const previousNextRunAt = task.nextRunAt;
    const wasDue = !!previousNextRunAt && Date.parse(previousNextRunAt) <= started.getTime();

    task.runState = 'running';
    task.lastRunAt = started.toISOString();
    task.lastError = null;
    this.save();

    try {
      this.logger(`[tasks] ejecutando ${task.id} (${manual ? 'manual' : 'programada'}): ${clip(task.title, 80)}`);
      const result = await this.runner(task, { manual });
      task.runCount++;
      task.lastThreadId = result?.threadId || task.lastThreadId;
      task.lastAcpSessionId = result?.acpSessionId || task.lastAcpSessionId;
      task.lastStopReason = result?.stopReason || null;
      if (result?.promptError) {
        task.lastRunStatus = 'failed';
        task.lastError = String(result.promptError);
      } else if (result?.stopReason === 'cancelled') {
        task.lastRunStatus = 'cancelled';
      } else {
        task.lastRunStatus = 'completed';
      }
      this.logger(`[tasks] ${task.id} terminada: ${task.lastRunStatus}`);
      return result || { task };
    } catch (e) {
      task.runCount++;
      task.lastRunStatus = 'failed';
      task.lastError = e?.message || String(e);
      this.logger(`[tasks] ${task.id} falló: ${task.lastError}`);
      return { task, error: task.lastError };
    } finally {
      task.runState = 'idle';
      if (task.schedule.type === 'cron') {
        if (!task.enabled) {
          task.nextRunAt = null;
        } else if (!manual || wasDue) {
          try {
            task.nextRunAt = this.computeNextRun(task, new Date());
          } catch (e) {
            task.enabled = false;
            task.nextRunAt = null;
            task.lastError = `cron inválido tras ejecutar: ${e.message}`;
          }
        } else {
          task.nextRunAt = previousNextRunAt;
        }
      } else if (!manual || wasDue) {
        task.enabled = false;
        task.nextRunAt = null;
      } else {
        task.nextRunAt = previousNextRunAt;
      }
      this.running.delete(task.id);
      this.save();
    }
  }
}
