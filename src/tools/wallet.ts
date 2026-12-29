import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { address, createSolanaRpc } from '@solana/kit';
import { textResult, type ToolContext } from '../context.js';
import { remainingAtomic, toUsd } from '../x402.js';

export function registerWalletTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'wallet_status',
    {
      description:
        "Show the agent wallet: address, network, SOL, USDC, the deposit still locked in payment channels, and today's remaining spending budget under the caps. Takes no arguments and never moves money. Call it first when a payment fails, to tell an empty wallet apart from a cap that has been reached.",
      inputSchema: {},
    },
    async () => {
      const owner = address(await ctx.payer.address());
      const rpc = createSolanaRpc(ctx.config.rpcUrl);
      const lamports = (await rpc.getBalance(owner, { commitment: 'confirmed' }).send()).value;
      const tokens = await rpc
        .getTokenAccountsByOwner(owner, { mint: address(ctx.config.usdcMint) }, { encoding: 'jsonParsed', commitment: 'confirmed' })
        .send();
      const usdcAtomic = tokens.value.reduce(
        (s, a) => s + BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount),
        0n,
      );
      const locked = toUsd((await ctx.payer.openChannels()).reduce((s, r) => s + remainingAtomic(r), 0n));
      return textResult({
        address: owner,
        network: ctx.config.network,
        sol: Number(lamports) / 1e9,
        usdc: toUsd(usdcAtomic),
        locked_in_channels_usd: locked,
        caps: {
          max_payment_usd: ctx.config.maxPaymentUsd,
          daily_cap_usd: ctx.config.dailyCapUsd,
          max_deposit_usd: ctx.config.maxDepositUsd,
        },
        spent_today_usd: ctx.guard.spentToday(),
        remaining_today_usd: ctx.guard.remainingToday(),
      });
    },
  );
}
