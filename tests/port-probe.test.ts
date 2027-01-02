import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'http';
import { probePort } from '../src/port-probe.js';

describe('port-probe', () => {
  const servers: Server[] = [];

  function startServer(handler?: (req: any, res: any) => void): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
      const server = createServer(handler ?? ((_, res) => {
        res.writeHead(200);
        res.end('ok');
      }));
      servers.push(server);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as { port: number };
        resolve({ server, port: addr.port });
      });
    });
  }

  afterEach(async () => {
    for (const s of servers) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    servers.length = 0;
  });

  it('detects a running server immediately', async () => {
    const { port } = await startServer();
    const result = await probePort({ port, host: '127.0.0.1', timeoutMs: 5000 });
    expect(result.reachable).toBe(true);
    expect(result.attempts).toBe(1);
    expect(result.elapsedMs).toBeLessThan(2000);
  });

  it('times out when nothing is listening', async () => {
    // Use a port that's almost certainly not in use
    const result = await probePort({ port: 19999, host: '127.0.0.1', timeoutMs: 1500, intervalMs: 500 });
    expect(result.reachable).toBe(false);
    expect(result.error).toContain('Timeout');
    expect(result.attempts).toBeGreaterThanOrEqual(2);
  });

  it('detects a delayed server startup', async () => {
    // Start the server after 600ms
    let port: number;
    const serverPromise = new Promise<void>((resolve) => {
      setTimeout(async () => {
        const s = await startServer();
        port = s.port;
        resolve();
      }, 600);
    });

    // We need to know the port before the server starts, so use a different approach:
    // Start server immediately on a known port, stop it, wait, restart it
    const { server: tempServer, port: knownPort } = await startServer();
    await new Promise<void>((resolve) => tempServer.close(() => resolve()));
    servers.splice(servers.indexOf(tempServer), 1);

    // Start probing while server is down
    const probePromise = probePort({
      port: knownPort,
      host: '127.0.0.1',
      timeoutMs: 5000,
      intervalMs: 300,
    });

    // Restart after 800ms
    await new Promise<void>((resolve) => setTimeout(resolve, 800));
    const { server: restartedServer } = await new Promise<{ server: Server; port: number }>((resolve) => {
      const server = createServer((_, res) => { res.writeHead(200); res.end('ok'); });
      servers.push(server);
      server.listen(knownPort, '127.0.0.1', () => resolve({ server, port: knownPort }));
    });

    const result = await probePromise;
    expect(result.reachable).toBe(true);
    expect(result.attempts).toBeGreaterThan(1);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(700);
  });

  it('checks HTTP path and succeeds on 200', async () => {
    const { port } = await startServer();
    const result = await probePort({ port, host: '127.0.0.1', httpPath: '/', timeoutMs: 5000 });
    expect(result.reachable).toBe(true);
    expect(result.httpStatus).toBe(200);
  });

  it('reports HTTP non-2xx as not reachable after retrying until timeout', async () => {
    const { port } = await startServer((_, res) => {
      res.writeHead(500);
      res.end('error');
    });
    const result = await probePort({ port, host: '127.0.0.1', httpPath: '/', timeoutMs: 900, intervalMs: 200 });
    expect(result.reachable).toBe(false);
    expect(result.httpStatus).toBe(500);
    expect(result.attempts).toBeGreaterThanOrEqual(2);
    expect(result.error).toContain('500');
  });

  it('retries transient non-2xx HTTP responses until server returns 200', async () => {
    let reqCount = 0;
    const { port } = await startServer((_, res) => {
      reqCount++;
      if (reqCount < 3) {
        res.writeHead(503);
        res.end('starting');
      } else {
        res.writeHead(200);
        res.end('ready');
      }
    });
    const result = await probePort({
      port,
      host: '127.0.0.1',
      httpPath: '/health',
      timeoutMs: 3000,
      intervalMs: 100,
    });
    expect(result.reachable).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.attempts).toBe(3);
  });

  it('clamps HTTP check timeout to remaining caller timeoutMs', async () => {
    // Server accepts TCP but never sends an HTTP response
    const { port } = await startServer((_req, _res) => {
      // Intentionally hang without responding
    });
    const result = await probePort({
      port,
      host: '127.0.0.1',
      httpPath: '/',
      timeoutMs: 400,
      intervalMs: 150,
    });
    expect(result.reachable).toBe(false);
    expect(result.elapsedMs).toBeLessThan(1500);
    expect(result.error).toContain('Timeout');
  });

  it('does not tight-spin sockets when remaining time is less than intervalMs', async () => {
    const result = await probePort({
      port: 19997,
      host: '127.0.0.1',
      timeoutMs: 350,
      intervalMs: 200,
    });
    expect(result.reachable).toBe(false);
    expect(result.attempts).toBeGreaterThanOrEqual(1);
    expect(result.attempts).toBeLessThanOrEqual(5);
  });

  it('honors pre-aborted and in-flight AbortSignal cancellation', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await probePort({
      port: 19996,
      host: '127.0.0.1',
      timeoutMs: 5000,
      signal: preAborted.signal,
    });
    expect(res1.reachable).toBe(false);
    expect(res1.aborted).toBe(true);
    expect(res1.attempts).toBe(0);
    expect(res1.error).toContain('cancelled');

    const midAbort = new AbortController();
    setTimeout(() => midAbort.abort(), 150);
    const res2 = await probePort({
      port: 19996,
      host: '127.0.0.1',
      timeoutMs: 10000,
      intervalMs: 500,
      signal: midAbort.signal,
    });
    expect(res2.reachable).toBe(false);
    expect(res2.aborted).toBe(true);
    expect(res2.elapsedMs).toBeLessThan(1500);
  });

  it('returns structured result with all fields', async () => {
    const { port } = await startServer();
    const result = await probePort({ port, host: '127.0.0.1', timeoutMs: 5000 });
    expect(result).toHaveProperty('reachable');
    expect(result).toHaveProperty('elapsedMs');
    expect(result).toHaveProperty('attempts');
    expect(typeof result.reachable).toBe('boolean');
    expect(typeof result.elapsedMs).toBe('number');
    expect(typeof result.attempts).toBe('number');
  });
});
