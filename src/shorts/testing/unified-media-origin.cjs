const http = require('node:http');
const { once } = require('node:events');

// Disposable fixture counterpart of the managed Caddy ingress. Preserve Host for S3 signatures.
exports.unifiedMediaOrigin = async (t, { storage, moderation, streaming, transfer }) => {
  const upstreams = new Set();
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture').pathname;
    const origin = path.startsWith('/internal/media/') ? transfer
      : path === '/inspect' || path === '/health' ? moderation
      : path.startsWith('/internal/videos/') || path.startsWith('/videos/') ? streaming : storage;
    if (!origin) { res.writeHead(503); res.end(); return; }
    const upstream = http.request(new URL(req.url, origin), { method:req.method, headers:req.headers }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    upstreams.add(upstream); upstream.on('close', () => upstreams.delete(upstream));
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    res.on('close', () => upstream.destroy()); req.pipe(upstream);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { for (const request of upstreams) request.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
};
