import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

type JsonRpcId = string | number;

function isResponse(message: JSONRPCMessage): message is JSONRPCMessage & { id: JsonRpcId } {
  return 'id' in message && ('result' in message || 'error' in message);
}

/**
 * Stateless, buffered MCP transport for Lambda.
 *
 * Each HTTP POST gets a fresh McpServer + transport pair. Incoming JSON-RPC
 * requests are fed to the server and the transport collects the matching
 * responses; when every request has been answered the buffered result is
 * returned as a plain application/json body. No sessions, no SSE, nothing
 * left running between invocations — a good fit for a couple of calls a week.
 */
export class StatelessLambdaTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private responses: JSONRPCMessage[] = [];
  private pendingIds = new Set<JsonRpcId>();
  private settle?: () => void;

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    if (isResponse(message)) {
      this.responses.push(message);
      this.pendingIds.delete(message.id);
      if (this.pendingIds.size === 0) this.settle?.();
    }
    // Server-initiated requests/notifications (e.g. logging) have nowhere to
    // go in a buffered request/response cycle; drop them.
  }

  async close(): Promise<void> {
    this.onclose?.();
  }

  /**
   * Feed one incoming HTTP body (single message or batch) to the server and
   * resolve with the JSON-RPC response(s), or null when the body contained
   * only notifications/responses (HTTP 202 case).
   */
  async handle(body: unknown, timeoutMs = 25_000): Promise<JSONRPCMessage[] | null> {
    const messages = (Array.isArray(body) ? body : [body]) as JSONRPCMessage[];
    for (const message of messages) {
      if (message && typeof message === 'object' && 'method' in message && 'id' in message) {
        this.pendingIds.add((message as { id: JsonRpcId }).id);
      }
    }

    const done = new Promise<void>((resolve) => {
      this.settle = resolve;
      if (this.pendingIds.size === 0) resolve();
    });

    for (const message of messages) {
      this.onmessage?.(message);
    }

    if (this.pendingIds.size === 0 && this.responses.length === 0) {
      return null;
    }

    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          for (const id of this.pendingIds) {
            this.responses.push({
              jsonrpc: '2.0',
              id,
              error: { code: -32001, message: 'Request timed out inside the server' },
            } as JSONRPCMessage);
          }
          this.pendingIds.clear();
          resolve();
        }, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return this.responses;
  }
}
