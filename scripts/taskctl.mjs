import { config } from '../src/config.js';
import { parseTaskAddArgs, scheduleFromTaskOptions } from '../src/task-command-utils.js';

const base = `http://127.0.0.1:${config.taskControlPort}`;

function quoteArgs(argv) {
  return argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

async function request(method, endpoint, body) {
  let res;
  try {
    res = await fetch(`${base}${endpoint}`, {
      method,
      headers: {
        'x-task-control-token': config.taskControlToken,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`no se puede conectar con task-control en ${base}: ${e.message}`);
  }
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function print(data) {
  console.log(JSON.stringify(data, null, 2));
}

function usage() {
  console.log(`Uso:
  node scripts/taskctl.mjs channels
  node scripts/taskctl.mjs list
  node scripts/taskctl.mjs show <id>
  node scripts/taskctl.mjs add --channel <canal> --in 10m -- <prompt>
  node scripts/taskctl.mjs add --channel <canal> --at "2026-12-29 09:00" -- <prompt>
  node scripts/taskctl.mjs add --channel <canal> --cron "30 8 * * *" -- <prompt>
  node scripts/taskctl.mjs run <id>
  node scripts/taskctl.mjs pause <id>
  node scripts/taskctl.mjs resume <id>
  node scripts/taskctl.mjs remove <id>

Opciones de add: --cwd, --mode, --model, --title, --thread, --tz. Salida JSON.`);
}

async function main() {
  const [cmd = 'help', ...args] = process.argv.slice(2);
  const id = args[0] ? encodeURIComponent(args[0]) : '';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return usage();
  if (cmd === 'health') return print(await request('GET', '/health'));
  if (cmd === 'channels') return print(await request('GET', '/channels'));
  if (cmd === 'list') return print(await request('GET', '/tasks'));
  if (cmd === 'show') {
    if (!id) throw new Error('falta id');
    return print(await request('GET', `/tasks/${id}`));
  }
  if (cmd === 'add') {
    const { opts, prompt } = parseTaskAddArgs(quoteArgs(args));
    const payload = {
      prompt,
      title: opts.title,
      channel: opts.channel,
      cwd: opts.cwd,
      mode: opts.mode,
      model: opts.model,
      threadName: opts.thread,
      schedule: scheduleFromTaskOptions(opts),
      createdBy: 'taskctl',
    };
    return print(await request('POST', '/tasks', payload));
  }
  if (cmd === 'run' || cmd === 'pause' || cmd === 'resume') {
    if (!id) throw new Error('falta id');
    return print(await request('POST', `/tasks/${id}/${cmd}`));
  }
  if (cmd === 'remove' || cmd === 'delete' || cmd === 'rm') {
    if (!id) throw new Error('falta id');
    return print(await request('DELETE', `/tasks/${id}`));
  }
  usage();
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(`taskctl: ${e.message}`);
  process.exit(1);
});
