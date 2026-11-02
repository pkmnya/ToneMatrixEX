import { createServer } from 'vite';

// Loopback only. Real sample 404 responses exercise Tone's asynchronous failure path.
const server = await createServer({
  server: { host: '127.0.0.1', port: 4184, strictPort: true, open: false },
  plugins: [{
    name: 'browser-regression-faults',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.startsWith('/samples/musicbox/')) {
          response.statusCode = 404;
          response.end('Intentional sample failure for browser regression');
        } else next();
      });
    },
  }],
});
await server.listen();
server.printUrls();
console.log('Checks: /tests/browser/export.html and /tests/browser/playback.html');
