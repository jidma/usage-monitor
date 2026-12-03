/**
 * Shared MCP tool-server composition kit.
 *
 * Eliminates repeated ListTools / CallTool / ListResources / ReadResource
 * boilerplate across all first-party MCP servers.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

// ── Tool types ──────────────────────────────────────────────────────────────

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export type ToolResult = { content: Array<{ type: string; text: string }> };

export interface ToolHandler {
  definition: ToolDefinition;
  execute(args: Record<string, unknown>, context: Record<string, unknown>): ToolResult | Promise<ToolResult>;
}

// ── Resource types ──────────────────────────────────────────────────────────

export interface StaticResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** Called when this resource is read. */
  read(): string;
}

// ── Server creation ─────────────────────────────────────────────────────────

export interface ToolServerOptions {
  name: string;
  version?: string;
  tools: ToolHandler[];
  resources?: StaticResource[];
  /** Arbitrary context passed to every tool's execute(). */
  context?: Record<string, unknown>;
  /**
   * Optional hook to customize the Server after tools and resources are
   * registered. Use this for resource templates or other advanced handlers.
   */
  customize?: (server: Server) => void;
}

/**
 * Create an MCP Server with tools and resources pre-registered.
 *
 * The returned Server is ready to connect to a transport — stdio or HTTP.
 */
export function createToolServer(options: ToolServerOptions): Server {
  const { name, version = '1.0.0', tools, resources = [], context = {} } = options;

  const capabilities: Record<string, Record<string, never>> = { tools: {} };
  if (resources.length > 0) {
    capabilities.resources = {};
  }

  const server = new Server({ name, version }, { capabilities });

  // ── Tools ───────────────────────────────────────────────────────────────

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(t => t.definition),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name: toolName, arguments: args } = request.params;

    const tool = tools.find(t => t.definition.name === toolName);
    if (!tool) {
      return { content: [{ type: 'text', text: `Unknown tool: ${toolName}` }] };
    }

    try {
      return await tool.execute((args as Record<string, unknown>) ?? {}, context);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text', text: `Error: ${msg}` }] };
    }
  });

  // ── Resources ───────────────────────────────────────────────────────────

  if (resources.length > 0) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: resources.map(r => ({
        uri: r.uri,
        name: r.name,
        description: r.description,
        mimeType: r.mimeType ?? 'text/markdown',
      })),
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri } = request.params;
      const resource = resources.find(r => r.uri === uri);
      if (!resource) throw new Error(`Unknown resource: ${uri}`);
      return {
        contents: [{
          uri: resource.uri,
          mimeType: resource.mimeType ?? 'text/markdown',
          text: resource.read(),
        }],
      };
    });
  }

  // ── Customization hook ──────────────────────────────────────────────────

  if (options.customize) {
    options.customize(server);
  }

  return server;
}
