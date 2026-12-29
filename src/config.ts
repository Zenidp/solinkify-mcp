// Environment-driven configuration. Devnet defaults; every value can be
// overridden for mainnet.

export type Cluster = 'devnet' | 'mainnet';

export interface McpConfig {
  cluster: Cluster;
  /** CAIP-2 id of the cluster: the only network this agent pays on. */
  network: string;
  rpcUrl: string;
  /** USDC mint of the cluster (balance display). */
  usdcMint: string;
  /** Hard cap for a single payment, in USD. */
  maxPaymentUsd: number;
  /** Hard cap for total spend per UTC day, in USD. */
  dailyCapUsd: number;
  /** Largest deposit the agent locks in one payment channel, in USD. The
   *  deposit stays the agent's: unused funds come back when the channel closes. */
  maxDepositUsd: number;
  /** x402 service asked to refund a channel when its seller no longer answers. */
  x402Url: string;
  /** Where the agent keeps its payment-channel records (one file, mode 600). */
  channelsPath: string;
  /** Where today's spend is recorded (per cluster: devnet tests never eat the mainnet budget). */
  spendPath: string;
}

const CLUSTERS: Record<Cluster, { network: string; rpcUrl: string; usdcMint: string; x402Url: string }> = {
  devnet: {
    network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    rpcUrl: 'https://api.devnet.solana.com',
    usdcMint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    x402Url: 'https://x402-devnet.solinkify.com',
  },
  mainnet: {
    network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    rpcUrl: 'https://api.mainnet-beta.solana.com',
    usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    x402Url: 'https://x402.solinkify.com',
  },
};

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const v = parseFloat(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function loadConfig(): McpConfig {
  const raw = process.env['SOLINKIFY_NETWORK'] ?? 'devnet';
  const cluster: Cluster = raw === 'mainnet' || raw === 'mainnet-beta' ? 'mainnet' : 'devnet';
  const c = CLUSTERS[cluster];
  const home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? '.';
  return {
    cluster,
    network: c.network,
    rpcUrl: process.env['SOLANA_RPC_URL'] || c.rpcUrl,
    usdcMint: c.usdcMint,
    maxPaymentUsd: num('SOLINKIFY_MAX_PAYMENT_USD', 0.1),
    dailyCapUsd: num('SOLINKIFY_DAILY_CAP_USD', 5),
    maxDepositUsd: num('SOLINKIFY_MAX_DEPOSIT_USD', 1),
    x402Url: (process.env['SOLINKIFY_X402_URL'] || c.x402Url).replace(/\/+$/, ''),
    channelsPath:
      process.env['SOLINKIFY_CHANNELS_PATH'] || `${home}/.solinkify/x402-channels-${cluster}.json`,
    spendPath: process.env['SOLINKIFY_SPEND_PATH'] || `${home}/.solinkify/mcp-spend-${cluster}.json`,
  };
}
