import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch (e) {
    console.error(`[config] no se pudo leer .env: ${e.message}`);
  }
}

function req(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Falta ${name} en .env (ver .env.example)`);
  return v;
}
function opt(name, def = '') {
  return process.env[name] || def;
}
function csv(name) {
  return (process.env[name] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const allowedUserIds = [...new Set([...csv('ALLOWED_USER_IDS'), ...csv('DISCORD_APPROVER_IDS')])];

const defaultCwd = opt('DEVIN_CWD', 'C:\\Desarrollo\\virtual-workspace');

// Canales vigilados: channels.json (raíz del proyecto) tiene prioridad;
// si no existe, se usa un único canal desde DEVIN_CHANNEL_ID/NAME + DEVIN_CWD.
// Formato channels.json: [{ "name": "devin", "cwd": "C:\\..." }, { "id": "123", "cwd": "..." }]
function loadChannels() {
  const f = path.join(root, 'channels.json');
  if (fs.existsSync(f)) {
    try {
      const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (Array.isArray(arr)) {
        const list = arr
          .filter((c) => c && (c.name || c.id))
          .map((c) => ({ id: c.id || null, name: c.name || null, cwd: c.cwd || defaultCwd }));
        if (list.length) return list;
        console.warn('[config] channels.json vacío — usando canal único de .env');
      }
    } catch (e) {
      console.error(`[config] channels.json inválido: ${e.message} — usando canal único de .env`);
    }
  }
  return [
    {
      id: opt('DEVIN_CHANNEL_ID') || null,
      name: opt('DEVIN_CHANNEL_NAME', 'devin'),
      cwd: defaultCwd,
    },
  ];
}

const discordToken = req('DISCORD_BOT_TOKEN');
const derivedControlToken = crypto
  .createHash('sha256')
  .update(`devin-discord-task-control:${discordToken}`)
  .digest('hex');

export const config = {
  root,
  discordToken,
  guildId: opt('DEVIN_GUILD_ID'),
  channels: loadChannels(),
  allowedUserIds,
  defaultCwd,
  devinExe:
    opt('DEVIN_EXE') ||
    'C:\\Users\\Carlos\\AppData\\Local\\devin\\cli\\bin\\devin.exe',
  dataDir: path.join(root, 'data'),
  editIntervalMs: Number(opt('EDIT_INTERVAL_MS', '1500')),
  statusIntervalMs: Number(opt('STATUS_INTERVAL_MS', '2000')),
  permissionTimeoutMs: Number(opt('PERMISSION_TIMEOUT_MS', String(60 * 60 * 1000))),
  taskIntervalMs: Number(opt('TASK_INTERVAL_MS', '30000')),
  taskMaxConcurrent: Number(opt('TASK_MAX_CONCURRENT', '2')),
  taskControlPort: Number(opt('TASK_CONTROL_PORT', '39172')),
  taskControlToken: opt('TASK_CONTROL_TOKEN') || derivedControlToken,
  maxImages: 4,
  maxImageBytes: 8 * 1024 * 1024,
};

export function isAllowedUser(id) {
  // Sin lista configurada no se permite a nadie (fail-closed).
  return config.allowedUserIds.length > 0 && config.allowedUserIds.includes(id);
}
