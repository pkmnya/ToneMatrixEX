import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const OFFLINE_LIMITS = { maxEntries: 256, maxBytes: 32 * 1024 * 1024, maxAssetBytes: 8 * 1024 * 1024 };
const core = ['index.html', 'lang.json', 'description_zh.html', 'description_en.html', 'favicon.svg', 'manifest.json'];
/** Keep public/lang.json canonical while exposing a supported bundled fallback in dev/build. */
export function bundledLanguagePlugin() {
  const id = '\0virtual:tmx-translations';
  let file;
  return {
    name: 'bundled-language-fallback',
    configResolved(config) { file = path.resolve(config.publicDir, 'lang.json'); },
    resolveId(source) { if (source === 'virtual:tmx-translations') return id; },
    load(source) {
      if (source !== id) return;
      this.addWatchFile(file);
      return `export default ${JSON.stringify(fs.readFileSync(file, 'utf8'))};`;
    },
    handleHotUpdate(context) {
      if (path.resolve(context.file) !== file) return;
      const module = context.server.moduleGraph.getModuleById(id);
      if (module) context.server.moduleGraph.invalidateModule(module);
      context.server.ws.send({ type: 'full-reload' });
      return [];
    },
  };
}

export const isOfflineAsset = file => core.includes(file) ||
  /^assets\/[^/]+\.(?:js|css|svg|png|woff2?)$/.test(file) || /^samples\/(?:piano\/(?:A[0-5]|C[1-7])\.mp3|musicbox\/(?:A[0-5]|C[1-7])\.wav)$/.test(file);

export function createOfflineBuild(entries, template) {
  const assets = entries.filter(entry => isOfflineAsset(entry.path)).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (assets.length > OFFLINE_LIMITS.maxEntries || assets.some(entry => !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > OFFLINE_LIMITS.maxAssetBytes) ||
      assets.reduce((sum, entry) => sum + entry.size, 0) > OFFLINE_LIMITS.maxBytes || core.some(file => !assets.some(entry => entry.path === file))) {
    throw new Error('Offline asset manifest is incomplete or exceeds its cache budget');
  }
  const version = createHash('sha256').update(template).update(JSON.stringify(assets)).digest('hex').slice(0, 20);
  return { version, assets, ...OFFLINE_LIMITS };
}

/** Production web only: generate the worker from content hashes without editing public/. */
export function pwaPlugin() {
  let config;
  return {
    name: 'bounded-production-offline', apply: 'build',
    configResolved(value) { config = value; },
    transformIndexHtml() {
      const security = JSON.parse(fs.readFileSync(path.resolve(config.root, 'src-tauri/tauri.conf.json'), 'utf8')).app.security.csp;
      const web = { ...security, 'connect-src': security['connect-src'].split(' ').filter(value => !['ipc:', 'http://ipc.localhost', 'https://ipc.localhost'].includes(value)).join(' ') };
      return [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: Object.entries(web).map(([key, value]) => `${key} ${value}`).join('; ') }, injectTo: 'head-prepend' }];
    },
    writeBundle(options) {
      const output = path.resolve(config.root, options.dir ?? config.build.outDir);
      const files = fs.readdirSync(output, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
      const entries = [];
      for (const file of files) {
        const absolute = path.join(file.parentPath, file.name);
        const relative = path.relative(output, absolute).split(path.sep).join('/');
        if (!isOfflineAsset(relative)) continue;
        const size = fs.statSync(absolute).size;
        if (size > OFFLINE_LIMITS.maxAssetBytes) throw new Error(`Offline asset exceeds budget: ${relative}`);
        entries.push({ path: relative, size, hash: createHash('sha256').update(fs.readFileSync(absolute)).digest('hex') });
      }
      const template = fs.readFileSync(path.resolve(config.publicDir, 'sw.js'), 'utf8');
      const build = createOfflineBuild(entries, template);
      const worker = template.replace('/*__TMX_PRECACHE__*/ null', JSON.stringify(build));
      fs.writeFileSync(path.join(output, 'sw.js'), worker);
    },
  };
}
