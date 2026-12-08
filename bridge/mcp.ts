import { DesignCore, type McpServerConfig } from "lane/core";

export function nativeMcpTestServer(server: McpServerConfig) {
  return DesignCore.mcpTestServer(server);
}
