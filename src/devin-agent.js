// Gestor del proceso `devin.exe acp` (Agent Client Protocol sobre stdio NDJSON).
// Un solo proceso agente aloja todas las sesiones ACP (una por hilo de Discord).
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const CLIENT_INFO = { name: 'devin-discord', title: 'Devin Discord', version: '0.1.0' };

export class DevinAgent {
  #child = null;
  #conn = null;
  #init = null;
  #starting = null;
  #handlers;

  constructor({ exePath, onUpdate, onPermission, onExit }) {
    this.exePath = exePath;
    this.#handlers = { onUpdate, onPermission, onExit };
    // Cliente ACP que implementa la interfaz Client del SDK.
    // NO anunciamos capacidad fs: el agente usa sus propias tools, de modo que
    // escrituras/ejecuciones pasan por session/request_permission -> Discord.
    this.client = {
      sessionUpdate: (params) => this.#handlers.onUpdate?.(params),
      requestPermission: (params) =>
        this.#handlers.onPermission
          ? this.#handlers.onPermission(params)
          : Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      readTextFile: () => Promise.reject(new Error('fs/read_text_file no disponible')),
      writeTextFile: () => Promise.reject(new Error('fs/write_text_file no disponible')),
    };
  }

  get running() {
    return !!this.#child && this.#child.exitCode === null && !!this.#conn;
  }

  get midTurnPrompts() {
    return this.#init?.agentCapabilities?._meta?.['cognition.ai/midTurnPrompts'] === true;
  }

  async ensure() {
    if (this.running) return this.#conn;
    if (!this.#starting) {
      this.#starting = this.#start()
        .catch((e) => {
          console.error('[devin] fallo al arrancar agente ACP:', e?.message || e);
          this.#child?.kill();
          this.#conn = null;
          this.#init = null;
          throw e;
        })
        .finally(() => {
          this.#starting = null;
        });
    }
    return this.#starting;
  }

  async #start() {
    this.#child?.kill();
    const child = spawn(this.exePath, ['acp'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    this.#child = child;
    child.on('error', (e) => console.error('[devin] spawn error:', e.message));
    child.on('exit', (code, signal) => {
      console.log(`[devin] proceso acp terminado (code=${code} signal=${signal})`);
      this.#conn = null;
      this.#init = null;
      this.#handlers.onExit?.(code, signal);
    });

    const input = Writable.toWeb(child.stdin);
    const output = Readable.toWeb(child.stdout);
    const stream = acp.ndJsonStream(input, output);
    const conn = new acp.ClientSideConnection(() => this.client, stream);
    this.#conn = conn;

    const init = await conn.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: CLIENT_INFO,
    });
    console.log(
      `[devin] ACP inicializado (protocol v${init.protocolVersion}, agent=${init.agentInfo?.name ?? '?'})`,
    );
    this.#init = init;
    return conn;
  }

  async newSession(cwd) {
    const conn = await this.ensure();
    return conn.newSession({ cwd, mcpServers: [] });
  }

  async listSessions(cursor) {
    const conn = await this.ensure();
    return conn.unstable_listSessions(cursor ? { cursor } : {});
  }

  async loadSession(sessionId, cwd) {
    const conn = await this.ensure();
    return conn.loadSession({ sessionId, cwd, mcpServers: [] });
  }

  async prompt(sessionId, blocks) {
    const conn = await this.ensure();
    return conn.prompt({ sessionId, prompt: blocks });
  }

  async cancel(sessionId) {
    const conn = await this.ensure();
    return conn.cancel({ sessionId });
  }

  async setMode(sessionId, modeId) {
    const conn = await this.ensure();
    return conn.setSessionMode({ sessionId, modeId });
  }

  async setModel(sessionId, modelId) {
    const conn = await this.ensure();
    return conn.unstable_setSessionModel({ sessionId, modelId });
  }

  async setConfigOption(sessionId, configId, value) {
    const conn = await this.ensure();
    return conn.unstable_setSessionConfigOption({ sessionId, configId, value });
  }

  kill() {
    this.#child?.kill();
    this.#child = null;
    this.#conn = null;
    this.#init = null;
  }
}
