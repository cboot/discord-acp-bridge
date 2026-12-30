import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { TaskScheduler } from '../src/task-scheduler.js';
import { startTaskControlServer } from '../src/task-control.js';

const file = path.join(os.tmpdir(), `devin-task-control-test-${process.pid}-${Date.now()}.json`);
const token = 'test-token';
let server;

function cleanup() {
  try { fs.unlinkSync(file); } catch {}
}

try {
  const scheduler = new TaskScheduler({
    file,
    runner: async () => ({ threadId: 'thread-test', acpSessionId: 'session-test', stopReason: 'end_turn' }),
  });
  const channel = { id: 'channel-1', name: 'devin-test', cwd: process.cwd() };
  server = startTaskControlServer({
    port: 0,
    token,
    scheduler,
    listChannels: () => [channel],
    resolveChannel: (ref) => {
      if (!ref || ref === channel.id || ref === channel.name) return channel;
      throw new Error('canal desconocido');
    },
  });
  await once(server, 'listening');
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function api(method, endpoint, body, useToken = token) {
    const res = await fetch(`${base}${endpoint}`, {
      method,
      headers: { 'x-task-control-token': useToken, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  const unauthorized = await api('GET', '/tasks', undefined, 'bad');
  if (unauthorized.status !== 401) throw new Error('auth no rechaza token incorrecto');

  const created = await api('POST', '/tasks', {
    prompt: 'prueba api',
    channel: 'devin-test',
    threadName: 'Hilo API',
    schedule: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
  });
  if (created.status !== 201 || !created.data.task?.id) throw new Error(`create falló: ${JSON.stringify(created)}`);
  if (created.data.task.threadName !== 'Hilo API') throw new Error('threadName no atravesó la API');

  const id = created.data.task.id;
  const listed = await api('GET', '/tasks');
  if (!listed.data.tasks.some((t) => t.id === id)) throw new Error('list no contiene la tarea');

  const run = await api('POST', `/tasks/${id}/run`);
  if (run.status !== 202) throw new Error('run no aceptado');
  await new Promise((r) => setTimeout(r, 50));

  const shown = await api('GET', `/tasks/${id}`);
  if (shown.data.task.lastRunStatus !== 'completed') throw new Error('la ejecución manual no completó');

  const removed = await api('DELETE', `/tasks/${id}`);
  if (removed.status !== 200 || !removed.data.removed) throw new Error('remove falló');

  console.log('task-control-test ok');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  server?.close();
  cleanup();
}
