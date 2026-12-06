import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function findBrowserExecutable() {
  const envPath = process.env.TMX_BROWSER_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const localAppData = process.env.LOCALAPPDATA ?? '';
  const playwrightRoot = path.join(localAppData, 'ms-playwright');
  if (localAppData && fs.existsSync(playwrightRoot)) {
    const entries = fs.readdirSync(playwrightRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
    const headlessDirs = entries
      .filter((d) => d.name.startsWith('chromium_headless_shell-'))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const dir of headlessDirs) {
      const exe = path.join(playwrightRoot, dir.name, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
      if (fs.existsSync(exe)) return exe;
      const unixBin = path.join(playwrightRoot, dir.name, 'chrome-headless-shell-linux', 'chrome-headless-shell');
      if (fs.existsSync(unixBin)) return unixBin;
    }
    const chromeDirs = entries
      .filter((d) => d.name.startsWith('chromium-'))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const dir of chromeDirs) {
      const exe = path.join(playwrightRoot, dir.name, 'chrome-win64', 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }

  const systemCandidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(
    'No Chromium/Chrome/Edge executable found. Set TMX_BROWSER_PATH or install Playwright Chromium.'
  );
}

class CdpSession {
  #ws;
  #nextId = 1;
  #pending = new Map();

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject, timer } = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) {
          reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const [, pending] of this.#pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP WebSocket closed'));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = (err) => {
        ws.removeEventListener('open', onOpen);
        reject(new Error(`Failed to connect CDP WebSocket: ${err?.message ?? 'unknown error'}`));
      };
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
    });
    return new CdpSession(ws);
  }

  send(method, params = {}, timeoutMs = 60_000) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP call ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      // ignore
    }
  }
}

export class HeadlessRenderWorker {
  #workerUrl;
  #proc = null;
  #session = null;
  #userDataDir = null;
  #ready = false;
  #bootPromise = null;
  #queue = Promise.resolve();

  constructor(workerUrl) {
    this.#workerUrl = workerUrl;
  }

  get isReady() {
    return this.#ready && Boolean(this.#proc) && !this.#proc.killed;
  }

  async ensureReady() {
    if (this.isReady) return;
    if (this.#bootPromise) return this.#bootPromise;
    this.#bootPromise = this.#boot().finally(() => {
      this.#bootPromise = null;
    });
    return this.#bootPromise;
  }

  async #boot() {
    await this.dispose();
    const exe = findBrowserExecutable();
    this.#userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmx-worker-'));

    const args = [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      `--user-data-dir=${this.#userDataDir}`,
      'about:blank',
    ];

    const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.#proc = proc;

    const debugBaseUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for headless browser DevTools endpoint. stderr:\n${stderr}`));
      }, 15_000);

      const onData = (chunk) => {
        stderr += chunk.toString('utf8');
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
        if (match) {
          clearTimeout(timer);
          proc.stderr?.off('data', onData);
          const wsUrl = new URL(match[1]);
          resolve(`http://${wsUrl.host}`);
        }
      };

      proc.stderr?.on('data', onData);
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited prematurely with code ${code}. stderr:\n${stderr}`));
      });
    });

    proc.once('exit', () => {
      this.#ready = false;
      this.#session?.close();
      this.#session = null;
      this.#proc = null;
    });

    const targetsRes = await fetch(`${debugBaseUrl}/json/list`);
    if (!targetsRes.ok) throw new Error(`Failed to query CDP targets: ${targetsRes.status}`);
    const targets = await targetsRes.json();
    let pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      const newRes = await fetch(`${debugBaseUrl}/json/new?about:blank`, { method: 'PUT' });
      pageTarget = await newRes.json();
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not acquire CDP page target');
    }

    const session = await CdpSession.connect(pageTarget.webSocketDebuggerUrl);
    this.#session = session;
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Page.navigate', { url: this.#workerUrl });

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const evalRes = await session.send('Runtime.evaluate', {
        expression: 'Boolean(window.__TMX_WORKER_READY__)',
        returnByValue: true,
      });
      if (evalRes?.result?.value === true) {
        this.#ready = true;
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Worker page did not become ready within 20s at ${this.#workerUrl}`);
  }

  evaluate(fnName, arg, timeoutMs = 120_000) {
    const task = this.#queue.then(async () => {
      await this.ensureReady();
      const expr = arg === undefined
        ? `window.${fnName}()`
        : `window.${fnName}(${JSON.stringify(arg)})`;
      const res = await this.#session.send(
        'Runtime.evaluate',
        { expression: expr, awaitPromise: true, returnByValue: true },
        timeoutMs
      );
      if (res?.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Worker evaluation failed';
        throw new Error(desc);
      }
      return res?.result?.value;
    });

    this.#queue = task.catch(() => {});
    return task;
  }

  async render(request) {
    return this.evaluate('__TMX_RENDER__', request, 180_000);
  }

  async getPresets() {
    await this.ensureReady();
    const res = await this.#session.send('Runtime.evaluate', {
      expression: 'window.__TMX_PRESETS__',
      returnByValue: true,
    });
    return res?.result?.value ?? {};
  }

  async dispose() {
    this.#ready = false;
    try {
      this.#session?.close();
    } catch {
      // ignore
    }
    this.#session = null;

    if (this.#proc && !this.#proc.killed) {
      try {
        this.#proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.#proc = null;

    if (this.#userDataDir) {
      const dir = this.#userDataDir;
      this.#userDataDir = null;
      setTimeout(() => {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          // ignore locked temp cleanup on Windows
        }
      }, 300);
    }
  }
}
