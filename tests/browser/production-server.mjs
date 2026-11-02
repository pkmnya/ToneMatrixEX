import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const base = process.argv[2] ?? '/';
const port = Number(process.argv[3] ?? 4190);
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base) || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid test base/port');
const root = path.resolve('dist');
const types = {'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.mp3':'audio/mpeg','.wav':'audio/wav'};
http.createServer((request,response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url,'http://127.0.0.1').pathname);
    if (pathname === '/__checks/offline.html') {
      response.setHeader('Content-Type','text/html; charset=utf-8');
      response.end(fs.readFileSync('tests/browser/offline.html','utf8').replaceAll('__APP_BASE__',base)); return;
    }
    let file;
    if (pathname === '/__checks/offline.js') file = path.resolve('tests/browser/offline.js');
    else {
      if (!pathname.startsWith(base)) { response.writeHead(404).end(); return; }
      const relative = pathname.slice(base.length) || 'index.html';
      file = path.resolve(root,relative);
      if (!file.startsWith(root+path.sep)) { response.writeHead(403).end(); return; }
    }
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404).end(); return; }
    response.setHeader('Content-Type',types[path.extname(file)]??'application/octet-stream');
    response.setHeader('Cache-Control','no-store'); // prove offline results come from the worker
    response.end(fs.readFileSync(file));
  } catch { response.writeHead(400).end(); }
}).listen(port,'127.0.0.1',() => console.log(`Production check: http://127.0.0.1:${port}/__checks/offline.html (${base})`));
