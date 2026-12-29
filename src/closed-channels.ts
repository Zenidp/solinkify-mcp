// Channel records whose channel no longer exists on-chain.
//
// A channel can close without this client: the facilitator closes idle ones,
// or a forced close completes. Closing pays the unused deposit back to the
// payer, but the SDK keeps using its record, and every later payment to that
// seller is refused. These records are safe to drop.
import { address, createSolanaRpc, getBase64Encoder } from '@solana/kit';
import type { BatchClientChannelRecord } from './channel-store.js';
import { CHANNEL_STATUS } from './force-close.js';

/** A transaction can land for 150 slots after its blockhash. Twice that after
 *  the open slot, a missing account means closed, not still opening. */
const OPENING_SLOTS = 300n;
/** getMultipleAccounts limit. */
const RPC_BATCH = 100;

/** Keys of the records whose channel is gone, or paid out and awaiting
 *  removal. Throws when the chain cannot be read, so a failing RPC never makes
 *  a live channel look closed. */
export async function closedChannelKeys(
  rpcUrl: string,
  records: Record<string, BatchClientChannelRecord>,
): Promise<string[]> {
  const entries = Object.entries(records);
  const rpc = createSolanaRpc(rpcUrl);
  const closed: string[] = [];
  for (let i = 0; i < entries.length; i += RPC_BATCH) {
    const part = entries.slice(i, i + RPC_BATCH);
    const { context, value } = await rpc
      .getMultipleAccounts(
        part.map(([, r]) => address(r.channelId)),
        { encoding: 'base64', dataSlice: { offset: 0, length: 4 }, commitment: 'confirmed' },
      )
      .send();
    part.forEach(([key, r], j) => {
      const account = value[j];
      if (account) {
        const status = getBase64Encoder().encode(account.data[0])[3];
        if (status === CHANNEL_STATUS.distributed) closed.push(key);
      } else if (context.slot > BigInt(r.channelConfig.openSlot) + OPENING_SLOTS) closed.push(key);
    });
  }
  return closed;
}
