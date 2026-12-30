import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TaskScheduler } from '../src/task-scheduler.js';
import { parseTaskAddArgs, scheduleFromTaskOptions } from '../src/task-command-utils.js';

const file = path.join(os.tmpdir(), `devin-tasks-test-${process.pid}-${Date.now()}.json`);

function cleanup() {
  try { fs.unlinkSync(file); } catch {}
}

try {
  const parsed = parseTaskAddArgs('--channel devin --cron "30 8 * * *" --title "Revisión diaria" --thread "Hilo diario" -- Revisar logs --con cuidado');
  if (parsed.opts.channel !== 'devin' || parsed.opts.cron !== '30 8 * * *' || parsed.opts.title !== 'Revisión diaria' || parsed.opts.thread !== 'Hilo diario') {
    throw new Error('parseo de opciones incorrecto');
  }
  if (parsed.prompt !== 'Revisar logs --con cuidado') throw new Error('parseo del prompt incorrecto');
  const cronSchedule = scheduleFromTaskOptions(parsed.opts);
  if (cronSchedule.type !== 'cron' || cronSchedule.cron !== '30 8 * * *') throw new Error('schedule cron incorrecto');
  const soon = scheduleFromTaskOptions({ in: '10m' });
  if (soon.type !== 'at' || Date.parse(soon.at) <= Date.now()) throw new Error('schedule --in incorrecto');
  const futureAt = new Date(Date.now() + 86_400_000).toISOString().slice(0, 16).replace('T', ' ');
  const parsedAt = parseTaskAddArgs(`--at "${futureAt}" -- tarea puntual`);
  const atSchedule = scheduleFromTaskOptions(parsedAt.opts);
  if (atSchedule.type !== 'at' || Date.parse(atSchedule.at) <= Date.now()) throw new Error('schedule --at incorrecto');

  let runs = 0;
  const scheduler = new TaskScheduler({
    file,
    intervalMs: 50,
    runner: async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return { threadId: 'thread-test', acpSessionId: 'session-test', stopReason: 'end_turn' };
    },
  });

  const future = new Date(Date.now() + 60_000).toISOString();
  const futureTask = scheduler.add({
    prompt: 'tarea futura',
    channelId: 'chan',
    cwd: process.cwd(),
    threadName: '  Hilo persistente  ',
    schedule: { type: 'at', at: future },
  });
  if (futureTask.threadName !== 'Hilo persistente') throw new Error('threadName no se normalizó');
  await scheduler.runNow(futureTask.id).promise;
  if (!futureTask.enabled || futureTask.nextRunAt !== future) {
    throw new Error('una ejecución manual no debe consumir una tarea futura');
  }

  const dueTask = scheduler.add({
    prompt: 'tarea vencida',
    channelId: 'chan',
    cwd: process.cwd(),
    schedule: { type: 'at', at: new Date(Date.now() - 1000).toISOString() },
  });
  await scheduler.tick();
  await new Promise((r) => setTimeout(r, 100));
  if (dueTask.lastRunStatus !== 'completed' || dueTask.enabled || dueTask.nextRunAt) {
    throw new Error('catch-up de tarea vencida incorrecto');
  }

  const cronTask = scheduler.add({
    prompt: 'tarea cron',
    channelId: 'chan',
    cwd: process.cwd(),
    schedule: { type: 'cron', cron: '*/5 * * * *' },
  });
  if (!cronTask.nextRunAt || Date.parse(cronTask.nextRunAt) <= Date.now()) {
    throw new Error('nextRunAt cron inválido');
  }

  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (persisted.tasks.length !== 3) throw new Error('persistencia incorrecta');
  if (!persisted.tasks.some((t) => t.threadName === 'Hilo persistente')) throw new Error('threadName no se persistió');
  if (runs < 2) throw new Error('el runner no se ejecutó lo esperado');

  console.log('tasks-test ok');
  cleanup();
} catch (e) {
  cleanup();
  console.error(e);
  process.exit(1);
}
