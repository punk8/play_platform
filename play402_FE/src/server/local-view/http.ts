import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { LocalReadService, failureReply, sessionCookieName } from './service';

export const viewPath = '/local-sim', viewApiPath = '/local-sim/api';
const byteLimit = 8192;
export function trustedLocalRequest(req: IncomingMessage, port: number) {
  const hostCount = req.rawHeaders.filter((_value, index) => index % 2 === 0 && req.rawHeaders[index].toLowerCase() === 'host').length;
  return hostCount === 1 && req.socket.remoteAddress === '127.0.0.1' && req.headers.host === '127.0.0.1:' + port &&
    !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].some(key => req.headers[key] !== undefined);
}
export function trustedLocalUpgrade(req: IncomingMessage, port: number) {
  return trustedLocalRequest(req, port) && req.headers.origin === 'http://127.0.0.1:' + port &&
    req.url?.split('?')[0] === '/_next/hmr';
}
function json(res: ServerResponse, status: number, body: unknown, cookie?: string) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Vary', 'Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  if (cookie !== undefined) res.setHeader('Set-Cookie',
    sessionCookieName + '=' + cookie + '; Path=/local-sim; HttpOnly; SameSite=Strict' + (cookie ? '' : '; Max-Age=0'));
  res.writeHead(status); res.end(JSON.stringify(body));
}
type Preview = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
/** Shared transport guards; the V8 shell does not change read authorization or APIs. */
export function localReadHandler(service: LocalReadService, port: () => number, preview?: Preview, v8 = false) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const reject = (code: 'ACCESS_DENIED' | 'INVALID_REQUEST', status: number) => {
      const failed = failureReply(null, code, status); json(res, status, failed.body);
    };
    try {
      const boundPort = port();
      if (!trustedLocalRequest(req, boundPort)) return reject('ACCESS_DENIED', 403);
      const url = new URL(req.url ?? '/', 'http://127.0.0.1:' + boundPort);
      const rawPath = req.url?.split('?')[0] ?? '';
      if (!req.url?.startsWith('/') || req.url.startsWith('//') || /[%\\\\]/.test(rawPath) || rawPath !== url.pathname || url.origin !== 'http://127.0.0.1:' + boundPort) return reject('ACCESS_DENIED', 403);
      if (url.pathname === viewApiPath) {
        if (req.method !== 'POST') return reject('INVALID_REQUEST', 405);
        if (req.headers.origin !== url.origin || req.headers['sec-fetch-site'] === 'cross-site' ||
            req.headers['x-local-view'] !== '1') return reject('ACCESS_DENIED', 403);
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
            req.headers['content-encoding'] !== undefined || url.search) return reject('INVALID_REQUEST', 400);
        if (Number(req.headers['content-length'] ?? 0) > byteLimit) return reject('INVALID_REQUEST', 413);
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const raw of req) {
          const chunk = Buffer.from(raw); bytes += chunk.length;
          if (bytes > byteLimit) { reject('INVALID_REQUEST', 413); return; }
          chunks.push(chunk);
        }
        let input: unknown;
        try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject('INVALID_REQUEST', 400); }
        const reply = await service.handle(input, req.headers.cookie);
        return json(res, reply.status, reply.body, reply.cookie);
      }
      const asset = url.pathname.startsWith('/_next/static/') || /^\/playpot\/(brand-(icon|wordmark)\.png|fonts\/(figtree|jetbrains-mono)\.woff2)$/.test(url.pathname) ||
        (v8 && url.pathname === '/playpot/hero-drum-refined.png');
      if (preview && (req.method === 'GET' || req.method === 'HEAD') && (url.pathname === viewPath || (v8 && url.pathname === '/local-v8') || asset)) {
        res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
        await preview(req, res); return;
      }
      reject('INVALID_REQUEST', 404);
    } catch {
      if (!res.headersSent) json(res, 503, failureReply(null, 'QUERY_FAILED', 503).body);
      else res.end();
    }
  };
}
/** Dedicated loopback listener. It never forwards API requests to the normal Next app. */
export function createLocalReadServer(service: LocalReadService, port: number, preview?: Preview) {
  if (!Number.isSafeInteger(port) || (port !== 0 && port < 1024) || port > 65535) throw new Error('Explicit non-privileged local port required.');
  const server: ReturnType<typeof createServer> = createServer(localReadHandler(service, (): number => {
    const address = server.address(); return address && typeof address !== 'string' ? address.port : port;
  }, preview));
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  server.on('clientError', (_error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  return server;
}
