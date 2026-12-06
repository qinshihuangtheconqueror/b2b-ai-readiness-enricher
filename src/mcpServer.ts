/**
 * Minimal stateless MCP server (JSON-RPC 2.0 over HTTP POST) for Apify Standby.
 * Methods: initialize, ping, tools/list, tools/call (enrich_b2b_domain).
 * Every tools/call goes through processDomain(): SSRF guard + PPE budget guard.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ExtractorDeps } from './extractor';
import { processDomain } from './enrichService';
import type { PpeLedger } from './ppeBilling';

export const MCP_PATH = '/mcp';
export const SERVER_INFO = { name: 'b2b-ai-readiness-enricher', version: '0.1.0' } as const;
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_BATCH = 10;
const MAX_IN_FLIGHT = 8;

export const ENRICH_TOOL = {
  name: 'enrich_b2b_domain',
  description:
    'Deterministically enrich a public B2B company domain with AI-readiness signals: llms.txt, AI-crawler (GPTBot/ClaudeBot/PerplexityBot) robots.txt policy, public /pricing (amounts, tiers, free trial, self-serve vs sales-led) and trust/docs signals (SOC 2, ISO 27001, HIPAA, GDPR, status page, OpenAPI/docs). Public pages only; 403/404 are reported honestly, never bypassed. Billed $0.015 per successfully enriched company.',
  inputSchema: {
    type: 'object',
    properties: {
      domain: { type: 'string', description: 'Public company domain or URL, e.g. "stripe.com".', maxLength: 253 },
    },
    required: ['domain'],
    additionalProperties: false,
  },
  annotations: { title: 'Enrich B2B domain', readOnlyHint: true, destructiveHint: false, openWorldHint: true },
} as const;

type JsonRpcId = string | number | null;
export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpServerDeps {
  ledger: PpeLedger;
  extractor?: ExtractorDeps;
}

const rpcError = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });

export function createMcpHandler(deps: McpServerDeps) {
  let inFlight = 0;

  async function callTool(params: unknown): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
    const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
    if (p.name !== ENRICH_TOOL.name) return { error: { code: -32602, message: `Unknown tool: ${String(p.name)}` } };
    const args = (p.arguments ?? {}) as { domain?: unknown };
    if (typeof args.domain !== 'string' || args.domain.trim() === '' || args.domain.length > 2048) {
      return { error: { code: -32602, message: 'Invalid params: "domain" (non-empty string) is required' } };
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      return { result: toolResult({ status: 'error', billed: false, chargedUsd: 0, message: 'server busy, retry shortly' }, true) };
    }
    inFlight++;
    try {
      const outcome = await processDomain(args.domain, deps.ledger, deps.extractor);
      const isError = outcome.status !== 'enriched' && outcome.status !== 'not_billed_unreachable';
      const summary = deps.ledger.summary();
      return {
        result: toolResult(
          { ...outcome, billing: { remainingBudgetUsd: summary.remainingBudgetUsd, revenueUsd: summary.revenueUsd } },
          isError,
        ),
      };
    } finally {
      inFlight--;
    }
  }

  async function handleRpc(msg: unknown): Promise<JsonRpcResponse | null> {
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid Request');
    const req = msg as JsonRpcRequest;
    const isNotification = !('id' in req) || req.id === undefined;
    const id: JsonRpcId = isNotification ? null : (req.id as JsonRpcId);
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') return rpcError(id, -32600, 'Invalid Request');
    const respond = (result: unknown): JsonRpcResponse | null => (isNotification ? null : { jsonrpc: '2.0', id, result });

    switch (req.method) {
      case 'initialize': {
        const asked = (req.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
        const protocolVersion = typeof asked === 'string' && SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
        return respond({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: 'Call enrich_b2b_domain with a public company domain. Billed per successfully enriched company.',
        });
      }
      case 'ping':
        return respond({});
      case 'tools/list':
        return respond({ tools: [ENRICH_TOOL] });
      case 'tools/call': {
        const out = await callTool(req.params);
        if (out.error) return isNotification ? null : rpcError(id, out.error.code, out.error.message);
        return respond(out.result);
      }
      default:
        if (req.method.startsWith('notifications/')) return null;
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${req.method}`);
    }
  }

  async function handleBody(raw: string): Promise<{ status: number; payload: unknown | null }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 400, payload: rpcError(null, -32700, 'Parse error') };
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_BATCH) {
        return { status: 400, payload: rpcError(null, -32600, `Batch must contain 1-${MAX_BATCH} requests`) };
      }
      const out = (await Promise.all(parsed.map(handleRpc))).filter((r): r is JsonRpcResponse => r !== null);
      return out.length ? { status: 200, payload: out } : { status: 202, payload: null };
    }
    const res = await handleRpc(parsed);
    return res ? { status: 200, payload: res } : { status: 202, payload: null };
  }

  const server = http.createServer((req, res) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rpcError(null, -32603, 'Internal error')));
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (path === MCP_PATH || path === `${MCP_PATH}/`) {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
        res.end(JSON.stringify(rpcError(null, -32600, 'Use POST with a JSON-RPC 2.0 body')));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX_REQUEST_BYTES) {
          json(413, rpcError(null, -32600, 'Request too large'));
          req.destroy();
          return;
        }
        chunks.push(c as Buffer);
      }
      const { status, payload } = await handleBody(Buffer.concat(chunks).toString('utf8'));
      if (payload === null) {
        res.writeHead(status);
        res.end();
      } else json(status, payload);
      return;
    }
    if (req.method === 'GET' && (path === '/' || path === '/health')) {
      // Apify Standby readiness probe + simple health check.
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
      return;
    }
    json(404, { error: 'not_found', hint: `MCP endpoint is POST ${MCP_PATH}` });
  }

  return { handleRpc, handleBody, server };
}

function toolResult(payload: unknown, isError: boolean) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError };
}

export async function startMcpServer(port: number, deps: McpServerDeps, host = '0.0.0.0'): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const { server } = createMcpHandler(deps);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actual = (server.address() as AddressInfo).port;
  return { server, port: actual, close: () => new Promise<void>((r) => server.close(() => r())) };
}
