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

export const config = {
  root,
  discordToken: req('DISCORD_BOT_TOKEN'),
  guildId: opt('DEVIN_GUILD_ID'),
  channelId: opt('DEVIN_CHANNEL_ID'),
  channelName: opt('DEVIN_CHANNEL_NAME', 'devin'),
  allowedUserIds,
  defaultCwd: opt('DEVIN_CWD', 'C:\\Desarrollo\\virtual-workspace'),
  devinExe:
    opt('DEVIN_EXE') ||
    'C:\\Users\\Carlos\\AppData\\Local\\devin\\cli\\bin\\devin.exe',
  dataDir: path.join(root, 'data'),
  editIntervalMs: Number(opt('EDIT_INTERVAL_MS', '1500')),
  statusIntervalMs: Number(opt('STATUS_INTERVAL_MS', '2000')),
  permissionTimeoutMs: Number(opt('PERMISSION_TIMEOUT_MS', String(60 * 60 * 1000))),
  maxImages: 4,
  maxImageBytes: 8 * 1024 * 1024,
};

export function isAllowedUser(id) {
  // Sin lista configurada no se permite a nadie (fail-closed).
  return config.allowedUserIds.length > 0 && config.allowedUserIds.includes(id);
}
