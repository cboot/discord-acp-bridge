import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

function sendJson(res, status, body) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function readJson(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('body demasiado grande');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('JSON inválido');
  }
}

export function startTaskControlServer({
  host = '127.0.0.1',
  port,
  token,
  scheduler,
  listChannels,
  resolveChannel,
  logger = () => {},
}) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!tokenMatches(req.headers['x-task-control-token'], token)) {
        return sendJson(res, 401, { error: 'token inválido' });
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = req.method || 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, tasks: scheduler.tasks.length });
      }

      if (method === 'GET' && url.pathname === '/channels') {
        return sendJson(res, 200, { channels: listChannels() });
      }

      if (method === 'GET' && url.pathname === '/tasks') {
        return sendJson(res, 200, { tasks: scheduler.list() });
      }

      const showMatch = /^\/tasks\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && showMatch) {
        const task = scheduler.find(decodeURIComponent(showMatch[1]));
        if (!task) return sendJson(res, 404, { error: 'tarea no encontrada' });
        return sendJson(res, 200, { task });
      }

      if (method === 'POST' && url.pathname === '/tasks') {
        const body = await readJson(req);
        const prompt = String(body.prompt || '').trim();
        if (!prompt) throw new Error('falta prompt');
        if (!body.schedule || typeof body.schedule !== 'object') throw new Error('falta schedule');
        const channel = resolveChannel(body.channel);
        const cwd = body.cwd
          ? (path.isAbsolute(body.cwd) ? path.resolve(body.cwd) : path.resolve(channel.cwd, body.cwd))
          : channel.cwd;
        if (!fs.statSync(cwd).isDirectory()) throw new Error(`cwd no es un directorio: ${cwd}`);
        const task = scheduler.add({
          title: body.title,
          prompt,
          channelId: channel.id,
          channelName: channel.name,
          cwd,
          mode: body.mode || 'smart',
          model: body.model || null,
          threadName: body.threadName,
          schedule: body.schedule,
          createdBy: body.createdBy || 'task-control',
        });
        return sendJson(res, 201, { task });
      }

      const actionMatch = /^\/tasks\/([^/]+)\/(run|pause|resume)$/.exec(url.pathname);
      if (method === 'POST' && actionMatch) {
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        if (action === 'run') {
          const { task, promise } = scheduler.runNow(id);
          void promise.catch((e) => logger(`[task-control] ejecución manual falló: ${e.message}`));
          return sendJson(res, 202, { started: true, task });
        }
        const task = action === 'pause' ? scheduler.pause(id) : scheduler.resume(id);
        if (!task) return sendJson(res, 404, { error: 'tarea no encontrada' });
        return sendJson(res, 200, { task });
      }

      if (method === 'DELETE' && showMatch) {
        const task = scheduler.remove(decodeURIComponent(showMatch[1]));
        if (!task) return sendJson(res, 404, { error: 'tarea no encontrada' });
        return sendJson(res, 200, { removed: true, task });
      }

      return sendJson(res, 404, { error: 'ruta no encontrada' });
    } catch (e) {
      return sendJson(res, 400, { error: e?.message || String(e) });
    }
  });

  server.on('error', (e) => {
    logger(`[task-control] no se pudo escuchar en ${host}:${port}: ${e.message}`);
  });

  server.listen(port, host, () => {
    logger(`[task-control] API local en http://${host}:${port}`);
  });

  return server;
}
