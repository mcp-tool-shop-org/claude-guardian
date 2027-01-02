/**
 * TCP/HTTP port readiness probe.
 * Polls a localhost port until it accepts connections, with optional HTTP health check.
 * Zero external dependencies — uses Node built-in `net` and `http`.
 */

import { createConnection } from 'net';
import { get as httpGet } from 'http';

export interface PortProbeOptions {
  port: number;
  host?: string;
  intervalMs?: number;
  timeoutMs?: number;
  /** If set, performs an HTTP GET after TCP connects and checks for 2xx. */
  httpPath?: string;
  /** Optional AbortSignal to cancel the probe early. */
  signal?: AbortSignal;
}

export interface PortProbeResult {
  reachable: boolean;
  elapsedMs: number;
  attempts: number;
  httpStatus?: number;
  aborted?: boolean;
  error?: string;
}

/** Default probe thresholds. */
export const PROBE_DEFAULTS = {
  host: 'localhost',
  intervalMs: 500,
  timeoutMs: 30000,
  quickTimeoutMs: 3000,
} as const;

/**
 * Probe a TCP port with optional HTTP readiness check.
 * Retries transient TCP and non-2xx HTTP responses until the port is ready,
 * the timeout expires, or the optional AbortSignal is aborted. Never throws.
 */
export async function probePort(options: PortProbeOptions): Promise<PortProbeResult> {
  const host = options.host ?? PROBE_DEFAULTS.host;
  const intervalMs = Math.max(1, options.intervalMs ?? PROBE_DEFAULTS.intervalMs);
  const timeoutMs = Math.max(1, options.timeoutMs ?? PROBE_DEFAULTS.timeoutMs);
  const signal = options.signal;
  const startTime = Date.now();
  let attempts = 0;
  let lastHttpStatus: number | undefined;
  let lastHttpError: string | undefined;

  if (signal?.aborted) {
    return {
      reachable: false,
      elapsedMs: 0,
      attempts: 0,
      aborted: true,
      error: 'Probe cancelled',
    };
  }

  while (true) {
    const remainingBeforeAttempt = timeoutMs - (Date.now() - startTime);
    if (remainingBeforeAttempt <= 0) break;
    if (signal?.aborted) {
      return {
        reachable: false,
        elapsedMs: Date.now() - startTime,
        attempts,
        httpStatus: lastHttpStatus,
        aborted: true,
        error: 'Probe cancelled',
      };
    }

    attempts++;
    const tcpTimeout = Math.max(1, Math.min(intervalMs, remainingBeforeAttempt));
    const tcpOk = await tcpCheck(host, options.port, tcpTimeout, signal);

    if (signal?.aborted) {
      return {
        reachable: false,
        elapsedMs: Date.now() - startTime,
        attempts,
        httpStatus: lastHttpStatus,
        aborted: true,
        error: 'Probe cancelled',
      };
    }

    if (tcpOk) {
      if (!options.httpPath) {
        return { reachable: true, elapsedMs: Date.now() - startTime, attempts };
      }

      const remainingForHttp = timeoutMs - (Date.now() - startTime);
      if (remainingForHttp <= 0) break;

      const httpResult = await httpCheck(
        host,
        options.port,
        options.httpPath,
        Math.max(1, remainingForHttp),
        signal,
      );

      if (signal?.aborted) {
        return {
          reachable: false,
          elapsedMs: Date.now() - startTime,
          attempts,
          httpStatus: httpResult.status ?? lastHttpStatus,
          aborted: true,
          error: 'Probe cancelled',
        };
      }

      if (httpResult.ok) {
        return {
          reachable: true,
          elapsedMs: Date.now() - startTime,
          attempts,
          httpStatus: httpResult.status,
        };
      }

      lastHttpStatus = httpResult.status;
      lastHttpError = httpResult.error;
    }

    // Wait before next attempt, always sleeping up to remaining time to prevent tight socket spinning.
    const remaining = timeoutMs - (Date.now() - startTime);
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining), signal);
  }

  if (signal?.aborted) {
    return {
      reachable: false,
      elapsedMs: Date.now() - startTime,
      attempts,
      httpStatus: lastHttpStatus,
      aborted: true,
      error: 'Probe cancelled',
    };
  }

  const httpDetail = lastHttpStatus !== undefined
    ? `; last HTTP ${lastHttpStatus}: ${lastHttpError ?? 'non-2xx'}`
    : lastHttpError
      ? `; last HTTP error: ${lastHttpError}`
      : '';

  return {
    reachable: false,
    elapsedMs: Date.now() - startTime,
    attempts,
    httpStatus: lastHttpStatus,
    error: `Timeout after ${timeoutMs}ms (${attempts} attempts)${httpDetail}`,
  };
}

/** Quick TCP-only check: can we connect to host:port? */
function tcpCheck(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(ok);
    };

    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => finish(false), timeoutMs);

    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

/** HTTP GET check: does the server respond with 2xx on the given path within timeoutMs? */
function httpCheck(
  host: string,
  port: number,
  path: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (signal?.aborted) return Promise.resolve({ ok: false, error: 'Probe cancelled' });

  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof httpGet> | undefined;

    const finish = (result: { ok: boolean; status?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      req?.destroy();
      finish({ ok: false, error: 'Probe cancelled' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      req?.destroy();
      finish({ ok: false, error: 'HTTP check timed out' });
    }, timeoutMs);

    req = httpGet({ host, port, path, timeout: timeoutMs }, (res) => {
      // Drain the response body to prevent memory leaks
      res.resume();
      const status = res.statusCode ?? 0;
      finish({ ok: status >= 200 && status < 300, status });
    });

    req.on('error', (err) => {
      finish({ ok: false, error: err.message });
    });

    req.on('timeout', () => {
      req?.destroy();
      finish({ ok: false, error: 'HTTP request timed out' });
    });
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
