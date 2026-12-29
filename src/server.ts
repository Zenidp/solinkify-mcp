import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from './config.js';
import { loadWallet } from './wallet.js';
import { SpendGuard } from './guard.js';
import type { ToolContext } from './context.js';
import { Payer } from './x402.js';
import { registerWalletTools } from './tools/wallet.js';
import { registerX402Tools } from './tools/x402.js';
import { SERVER_VERSION } from './version.js';

export { SERVER_VERSION };

/** Build the Solinkify MCP server: pay x402 resources behind hard caps. */
export function createServer(): McpServer {
  const config = loadConfig();
  // The wallet loads on first use: a client must be able to connect and list
  // the tools before any keypair is configured, and x402_quote never needs
  // one. Spending tools raise the missing-wallet error inside the call.
  const ctx: ToolContext = {
    config,
    payer: new Payer(config, loadWallet),
    guard: new SpendGuard(config.maxPaymentUsd, config.dailyCapUsd, config.spendPath),
  };

  const server = new McpServer({ name: 'solinkify', version: SERVER_VERSION });
  registerWalletTools(server, ctx);
  registerX402Tools(server, ctx);
  return server;
}
