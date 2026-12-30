import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { TaskScheduler } from '../src/task-scheduler.js';
import { startTaskControlServer } from '../src/task-control.js';

const file = path.join(config.dataDir, 'taskctl-test-tasks.json');
try { fs.unlinkSync(file); } catch {}

const scheduler = new TaskScheduler({
  file,
  runner: async () => ({ threadId: 'thread-test', acpSessionId: 'session-test', stopReason: 'end_turn' }),
});
const channel = { id: 'channel-test', name: 'devin-test', cwd: process.cwd() };

const server = startTaskControlServer({
  port: config.taskControlPort,
  token: config.taskControlToken,
  scheduler,
  listChannels: () => [channel],
  resolveChannel: (ref) => {
    if (!ref || ref === channel.id || ref === channel.name) return channel;
    throw new Error('canal desconocido');
  },
});

function shutdown() {
  server.close();
  try { fs.unlinkSync(file); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`taskctl-test-server ready on ${config.taskControlPort}`);
