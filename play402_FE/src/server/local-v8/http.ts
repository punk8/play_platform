import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { localReadHandler } from '../local-view/http';
import { localPurchaseHandler } from '../local-purchase/http';
import type { LocalReadService } from '../local-view/service';
import type { LocalPurchaseService } from '../local-purchase/service';

/** One preview origin, two independent services. No credential exchange or API forwarding. */
export function createLocalV8Server(read: LocalReadService, purchase: LocalPurchaseService, port: number,
  preview?: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  if (!Number.isSafeInteger(port) || (port !== 0 && port < 1024) || port > 65535) throw new Error('Explicit non-privileged local port required.');
  const boundPort = (): number => {
    const address = server.address(); return address && typeof address !== 'string' ? address.port : port;
  };
  const readHandler = localReadHandler(read, boundPort, preview, true);
  const purchaseHandler = localPurchaseHandler(purchase, boundPort, preview);
  const server: ReturnType<typeof createServer> = createServer((req, res) => {
    const pathname = req.url?.split('?')[0];
    return pathname === '/local-buy' || pathname === '/local-buy/api' ? purchaseHandler(req, res) : readHandler(req, res);
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  server.on('clientError', (_error, socket) => { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); });
  return server;
}
