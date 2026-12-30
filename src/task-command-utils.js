export function splitCommandArgs(input) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(input || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (quote) throw new Error('comillas sin cerrar');
  if (cur) out.push(cur);
  return out;
}

export function parseTaskAddArgs(text) {
  const tokens = splitCommandArgs(text);
  const opts = {};
  const promptParts = [];
  const known = new Set(['channel', 'at', 'in', 'cron', 'tz', 'cwd', 'mode', 'model', 'title', 'thread']);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === '--') {
      promptParts.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const key = tok.slice(2).toLowerCase();
      if (!known.has(key)) throw new Error(`opción desconocida: \`${tok}\``);
      const value = tokens[++i];
      if (!value) throw new Error(`falta valor para \`${tok}\``);
      opts[key] = value;
    } else {
      promptParts.push(tok);
    }
  }
  const prompt = promptParts.join(' ').trim();
  if (!prompt) throw new Error('falta el prompt de la tarea');
  return { opts, prompt };
}

export function parseAtDate(value) {
  const raw = String(value || '').trim().replace(' ', 'T');
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) throw new Error(`fecha inválida: \`${value}\``);
  return d;
}

export function scheduleFromTaskOptions(opts) {
  const kinds = ['at', 'in', 'cron'].filter((k) => opts[k]);
  if (kinds.length !== 1) throw new Error('usa exactamente una de `--at`, `--in` o `--cron`');
  if (opts.at) {
    const at = parseAtDate(opts.at);
    if (at.getTime() <= Date.now()) throw new Error('`--at` debe ser una fecha futura');
    return { type: 'at', at: at.toISOString() };
  }
  if (opts.in) {
    const m = /^(\d+)([mhd])$/i.exec(opts.in.trim());
    if (!m) throw new Error('`--in` debe ser tipo `10m`, `2h` o `1d`');
    const mult = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()];
    return { type: 'at', at: new Date(Date.now() + Number(m[1]) * mult).toISOString() };
  }
  return { type: 'cron', cron: opts.cron, timezone: opts.tz || null };
}
