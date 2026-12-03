/**
 * Shared HTTP transport bootstrap for MCP servers.
 *
 * Handles session management, pending-request tracking, and the
 * POST/GET/DELETE /mcp routes that every HTTP-mode server needs.
 */

import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Express, Request, RequestHandler, Response } from 'express';
import { withRequestSignal } from './requestSignal.js';

/** Minimal interface for an MCP Server — avoids coupling to the concrete class. */
interface McpServer {
  connect(transport: StreamableHTTPServerTransport): Promise<void>;
}

/** Servers are closed to the LAN unless they opt out: the default bind address is loopback. */
/** Well under the 300 s body timeout of undici (the hub's fetch). */
export const DEFAULT_SSE_PING_MS = 30_000;
export const DEFAULT_BIND_HOST = '127.0.0.1';

/**
 * Host headers accepted by default. The SDK matches the HOSTNAME only (port-agnostic), so
 * `Host: host.docker.internal:3073` — what the hub container sends — is allowed by 'host.docker.internal'.
 * IPv6 literals need their brackets.
 */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'];

/** Environment variable that overrides the bind address of every server, e.g. MCP_BIND_HOST=0.0.0.0 to roll back. */
export const BIND_HOST_ENV = 'MCP_BIND_HOST';

const VALID_BIND_HOST = /^(?:[A-Za-z0-9.-]+|[0-9A-Fa-f:]+)$/;

/**
 * Bind address to listen on. Precedence: `MCP_BIND_HOST` (environment, for an emergency rollback without a code
 * change) > `options.host` > 127.0.0.1. Throws on a malformed value rather than silently falling back.
 */
export function resolveBindHost(optionHost?: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[BIND_HOST_ENV]?.trim();
  const host = fromEnv || optionHost || DEFAULT_BIND_HOST;
  if (!VALID_BIND_HOST.test(host)) {
    throw new Error(`Invalid bind host${fromEnv ? ` in ${BIND_HOST_ENV}` : ''}: ${JSON.stringify(host)}`);
  }
  return host;
}

export interface HttpMcpServerOptions {
  port: number;
  /**
   * Address to listen on (default 127.0.0.1, so a new server is not reachable from the LAN unless it opts out).
   * The `MCP_BIND_HOST` environment variable overrides this. Use '0.0.0.0' only for a server that must be reached
   * from another machine.
   */
  host?: string;
  /**
   * Hostnames accepted in the HTTP `Host` header (DNS-rebinding protection; port is ignored). Applied whatever the
   * bind address is. Default: localhost, 127.0.0.1, [::1] and host.docker.internal (the hub container's route in).
   */
  allowedHosts?: readonly string[];
  createServer: () => McpServer;
  /**
   * Express handlers installed right after the app is created (after the SDK's Host-header validation and JSON body
   * parser) and BEFORE the `/mcp` routes, so they guard `/mcp` too — `setupRoutes` registers after those routes and
   * cannot. Typical use: bearer-token auth. Default: none (existing servers are unchanged).
   */
  middleware?: readonly RequestHandler[];
  /** Extra routes to register on the Express app before listening. */
  setupRoutes?: (app: Express) => void;
  /** Called after the server starts listening. */
  onListening?: () => void;
  /** Redirect console.log to stderr (default: false). */
  redirectConsole?: boolean;
  /**
   * Keep-alive for the long GET /mcp stream: an SSE comment line every this many ms (default 30 s, 0 = none). The hub's client
   * (undici fetch) ends a response body that is silent for 300 s ("SSE stream disconnected: TypeError: terminated"), which cut every
   * host server's stream every 5 minutes. Comments are ignored by SSE parsers, so nothing else sees them.
   */
  ssePingIntervalMs?: number;
  /** Register SIGINT/SIGTERM handlers that close transports and exit (default: false). */
  registerSignalHandlers?: boolean;
}

export interface RunningHttpMcpServer {
  close(): Promise<void>;
  /** The underlying HTTP server (e.g. to read the bound address when `port` is 0). */
  readonly httpServer: HttpServer;
}

/**
 * Start an HTTP MCP server with session management and pending-request tracking.
 * Returns a handle for graceful shutdown — callers own the process lifecycle.
 */

/** Keep-alive comment lines only go onto an open SSE answer: on a plain JSON answer (or before the headers) a write would corrupt it. */
export function canPing(res: Pick<Response, 'headersSent' | 'writableEnded' | 'destroyed' | 'getHeader'>): boolean {
  return res.headersSent && !res.writableEnded && !res.destroyed && String(res.getHeader('content-type') ?? '').includes('text/event-stream');
}

export async function startHttpMcpServer(options: HttpMcpServerOptions): Promise<RunningHttpMcpServer> {
  const { port, createServer, setupRoutes, onListening, redirectConsole = false, registerSignalHandlers = false } = options;
  const host = resolveBindHost(options.host);
  const allowedHosts = [...(options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS)];

  if (redirectConsole) {
    console.log = (...args: unknown[]) => process.stderr.write(args.join(' ') + '\n');
  }

  const app = createMcpExpressApp({ host, allowedHosts });
  for (const handler of options.middleware ?? []) app.use(handler);
  const transports: Record<string, StreamableHTTPServerTransport> = {};
  const pendingRequests = new Map<string, number>();
  const closedSessions = new Set<string>();

  app.post('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    // A tool call that takes minutes must not look dead: its answer is an SSE stream, and a client such as the hub's undici fetch drops
    // a stream that is silent for 300 s ("terminated"). Comment lines keep it alive (clients ignore them). When the connection closes
    // before the answer was sent, `gone` aborts, so a long tool can stop waiting for a caller that left.
    const gone = new AbortController();
    const pingMs = options.ssePingIntervalMs ?? DEFAULT_SSE_PING_MS;
    const pinger = pingMs > 0 ? setInterval(() => {
      if (canPing(res)) res.write(': ping\n\n');
    }, pingMs) : null;
    pinger?.unref();
    res.once('close', () => {
      if (pinger) clearInterval(pinger);
      if (!res.writableFinished) gone.abort();
    });

    try {
      let transport: StreamableHTTPServerTransport;

      if (sessionId && transports[sessionId]) {
        transport = transports[sessionId];
      } else if (!sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => { transports[sid] = transport; },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (!sid) return;
          if (pendingRequests.get(sid)) {
            closedSessions.add(sid);
          } else {
            delete transports[sid];
          }
        };

        const server = createServer();
        await server.connect(transport);
        await withRequestSignal(gone.signal, () => transport.handleRequest(req, res, req.body));
        return;
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null,
        });
        return;
      }

      // Track pending requests to prevent session cleanup during in-flight work
      const sid = transport.sessionId ?? sessionId!;
      pendingRequests.set(sid, (pendingRequests.get(sid) ?? 0) + 1);
      try {
        await withRequestSignal(gone.signal, () => transport.handleRequest(req, res, req.body));
      } finally {
        const count = (pendingRequests.get(sid) ?? 1) - 1;
        if (count <= 0) {
          pendingRequests.delete(sid);
          if (closedSessions.has(sid)) {
            closedSessions.delete(sid);
            delete transports[sid];
          }
        } else {
          pendingRequests.set(sid, count);
        }
      }
    } catch (error) {
      console.error('Error handling MCP request:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }
    const pingMs = options.ssePingIntervalMs ?? DEFAULT_SSE_PING_MS;
    if (pingMs > 0) {
      const timer = setInterval(() => {
        if (res.headersSent && !res.writableEnded && !res.destroyed) res.write(': ping\n\n');
      }, pingMs);
      timer.unref();
      res.once('close', () => clearInterval(timer));
    }
    await transports[sessionId].handleRequest(req, res);
  });

  app.delete('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !transports[sessionId]) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }
    await transports[sessionId].handleRequest(req, res);
  });

  if (setupRoutes) {
    setupRoutes(app);
  }

  const httpServer = await new Promise<HttpServer>((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.once('error', reject);
  });

  onListening?.();

  const closeAllTransports = async () => {
    for (const sid of Object.keys(transports)) {
      try { await transports[sid].close(); delete transports[sid]; } catch { /* ignore */ }
    }
  };

  if (registerSignalHandlers) {
    const shutdown = async () => {
      await closeAllTransports();
      httpServer.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  return {
    httpServer,
    async close() {
      await closeAllTransports();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
