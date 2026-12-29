import fs from 'node:fs';
import { createKeyPairSignerFromBytes, getBase58Encoder, type KeyPairSigner } from '@solana/kit';

/**
 * Load the agent wallet. Either:
 *   SOLINKIFY_WALLET_PATH — path to a JSON-array keypair file (solana-keygen), or
 *   SOLINKIFY_WALLET_BS58 — a base58-encoded secret key (wallet exports).
 * The wallet is the agent's spending identity: pair it with the spend caps.
 *
 * Called lazily, on the first tool that needs it. Quotes run without a wallet.
 */
export async function loadWallet(): Promise<KeyPairSigner> {
  const path = process.env['SOLINKIFY_WALLET_PATH'];
  if (path) {
    const raw = JSON.parse(fs.readFileSync(path, 'utf8')) as number[];
    return createKeyPairSignerFromBytes(Uint8Array.from(raw));
  }
  const b58 = process.env['SOLINKIFY_WALLET_BS58'];
  if (b58) {
    return createKeyPairSignerFromBytes(Uint8Array.from(getBase58Encoder().encode(b58.trim())));
  }
  throw new Error(
    'This tool needs the agent wallet, so one must be configured: set SOLINKIFY_WALLET_PATH ' +
      '(path to a JSON keypair from `solana-keygen new`) or SOLINKIFY_WALLET_BS58 (base58 ' +
      'secret key). x402_quote works without it.',
  );
}
