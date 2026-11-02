const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Run the actual TS modules in Node without a second test bundler. Browser/audio
// adapters are injected by each test; Vite's asset base is the only source rewrite.
exports.loadSource = function loadSource(entry, mocks = {}, globals = {}) {
  const cache = new Map();
  function load(file) {
    const absolute = path.resolve(file);
    if (cache.has(absolute)) return cache.get(absolute).exports;
    const module = { exports: {} };
    cache.set(absolute, module);
    const source = fs.readFileSync(absolute, 'utf8').replaceAll('import.meta.env.BASE_URL', "'/'");
    const code = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const localRequire = name => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'virtual:tmx-translations') return { __esModule: true, default: fs.readFileSync(path.resolve('public/lang.json'), 'utf8') };
      if (name.endsWith('.css')) return {};
      if (!name.startsWith('.')) return require(name);
      return load(path.resolve(path.dirname(absolute), name + '.ts'));
    };
    new Function('require', 'module', 'exports', ...Object.keys(globals), code)(
      localRequire, module, module.exports, ...Object.values(globals),
    );
    return module.exports;
  }
  return load(entry);
};
