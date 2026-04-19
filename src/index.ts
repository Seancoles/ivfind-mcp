import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { IvFindClient } from "./ivfind-client.js";
import { registerTools } from "./tools.js";

// Package version — read statically so the compiled binary doesn't need
// filesystem access at runtime. Bump this alongside package.json.
const PACKAGE_NAME = "ivfind-mcp";
const PACKAGE_VERSION = "0.1.0";

function buildUserAgent(): string {
  const override = process.env.IVFIND_USER_AGENT;
  if (override && override.trim().length > 0) return override.trim();
  return `${PACKAGE_NAME}/${PACKAGE_VERSION}`;
}

async function main(): Promise<void> {
  const baseUrl = process.env.IVFIND_API_BASE_URL?.trim() || "https://ivfind.com/api/v1";
  const apiKey = process.env.IVFIND_API_KEY?.trim() || undefined;
  const userAgent = buildUserAgent();

  const client = new IvFindClient({ baseUrl, apiKey, userAgent });

  const server = new McpServer(
    { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    {
      instructions:
        "Read-only access to the ivfind.com IV therapy directory. Use search_providers to find " +
        "providers by location and service, get_provider for a full record, and list_services / " +
        "list_cities / list_states to explore the directory.",
    },
  );

  registerTools(server, client);

  // stdout is reserved for MCP protocol — never console.log. stderr is safe.
  const transport = new StdioServerTransport();

  // Handle graceful shutdown so the process exits cleanly when the parent
  // closes stdio (e.g. Claude Desktop shutting down the MCP subprocess).
  const shutdown = async (signal: string): Promise<void> => {
    process.stderr.write(`[ivfind-mcp] received ${signal}, shutting down\n`);
    try {
      await server.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(transport);
  process.stderr.write(
    `[ivfind-mcp] ${PACKAGE_VERSION} connected — baseUrl=${baseUrl} apiKey=${apiKey ? "set" : "none"}\n`,
  );
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[ivfind-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});
