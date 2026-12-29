// The way out that needs nobody else: the payer closes its own channel on the
// payment-channels program, without the seller and without an x402 service.
//
//   request_close  signed by the payer; starts the channel's grace period
//   seal + distribute  after it; anyone may send them, and the program itself
//                      pays the seller what was settled and the payer the rest
//
// Costs the agent a little SOL. The SDK builds these instructions but does not
// export them; layouts follow @x402/svm 2.35 (payment-channels program).
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';

const PROGRAM = address('CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX');
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
/** Token account owner the program pays rounding dust to, per network. */
export const TREASURY: Record<string, string> = {
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': '4zTeC5mVqWLruDexgU2mV66p9t5vCA9JyiZqdGDUspap',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Cs2zdfUNonRdRGsiZUQQLdTxzxVvJZmgiX2mpLYKuEqP',
};
const REQUEST_CLOSE = 5;
const SEAL = 6;
const DISTRIBUTE = 7;
const ALL_BPS = 10_000;
const CU_LIMIT = 150_000;
const CU_PRICE_MICROLAMPORTS = 50_000n;
/** Two transactions with priority fee, rounded up. */
const MIN_LAMPORTS = 30_000n;
/** The chain's clock may trail ours a little. */
const CLOCK_MARGIN_SECS = 5;

export const CHANNEL_STATUS = { open: 0, sealed: 1, closing: 2, distributed: 3 } as const;

export interface ChannelState {
  status: number;
  deposit: bigint;
  /** Paid or owed to the seller on-chain; the rest is the payer's. */
  settled: bigint;
  closureStartedAt: number;
  gracePeriod: number;
  payer: Address;
  payee: Address;
  mint: Address;
  rentPayer: Address;
}

/** Decode a channel account (fixed little-endian layout). */
export function decodeChannel(data: Uint8Array): ChannelState {
  if (data.length < 256 || data[0] !== 1) throw new Error('not a payment-channels channel account');
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (at: number) => getAddressDecoder().decode(data.subarray(at, at + 32));
  return {
    status: data[3]!,
    deposit: v.getBigUint64(12, true),
    settled: v.getBigUint64(20, true),
    closureStartedAt: Number(v.getBigInt64(36, true)),
    gracePeriod: v.getUint32(52, true),
    payer: key(88),
    payee: key(120),
    mint: key(184),
    rentPayer: key(216),
  };
}

async function tokenAccount(owner: Address, mint: Address, tokenProgram: Address): Promise<Address> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)],
  });
  return pda;
}

export function requestCloseInstruction(channel: Address, payer: KeyPairSigner): Instruction {
  return {
    programAddress: PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.READONLY_SIGNER },
      { address: channel, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.of(REQUEST_CLOSE),
  };
}

const sealInstruction = (channel: Address): Instruction => ({
  programAddress: PROGRAM,
  accounts: [{ address: channel, role: AccountRole.WRITABLE }],
  data: Uint8Array.of(SEAL),
});

export async function distributeInstruction(
  channel: Address,
  c: Pick<ChannelState, 'payer' | 'payee' | 'mint' | 'rentPayer'>,
  seller: Address,
  tokenProgram: Address,
  network: string,
): Promise<Instruction> {
  const treasury = TREASURY[network];
  if (!treasury) throw new Error(`no payment-channels treasury known for ${network}`);
  const ata = (owner: Address) => tokenAccount(owner, c.mint, tokenProgram);
  const [eventAuthority] = await getProgramDerivedAddress({ programAddress: PROGRAM, seeds: ['event_authority'] });
  // recipients: Vec<{ recipient: Pubkey, bps: u16 }>, the seller alone.
  const data = new Uint8Array(1 + 4 + 32 + 2);
  const v = new DataView(data.buffer);
  data[0] = DISTRIBUTE;
  v.setUint32(1, 1, true);
  data.set(getAddressEncoder().encode(seller), 5);
  v.setUint16(37, ALL_BPS, true);
  const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });
  const r = (a: Address) => ({ address: a, role: AccountRole.READONLY });
  return {
    programAddress: PROGRAM,
    accounts: [
      w(channel),
      w(c.payer),
      w(c.rentPayer),
      w(await ata(channel)),
      w(await ata(c.payer)),
      w(await ata(c.payee)),
      w(await ata(address(treasury))),
      r(c.mint),
      r(tokenProgram),
      r(eventAuthority),
      r(PROGRAM),
      w(await ata(seller)),
    ],
    data,
  };
}

function computeBudget(): Instruction[] {
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, CU_LIMIT, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, CU_PRICE_MICROLAMPORTS, true);
  return [limit, price].map((data) => ({ programAddress: COMPUTE_BUDGET, accounts: [], data }));
}

type Rpc = ReturnType<typeof createSolanaRpc>;

/** Sign, send and wait for confirmation. Simulated first, so a transaction
 *  the program would refuse is never paid for. */
async function send(rpc: Rpc, signer: KeyPairSigner, instructions: Instruction[]): Promise<string> {
  const { value: lifetime } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions([...computeBudget(), ...instructions], m),
  );
  const wire = getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(message));
  const signature = await rpc.sendTransaction(wire, { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
  for (let i = 0; i < 40; i++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const s = value[0];
    if (s?.err) throw new Error(`transaction ${signature} failed on-chain`);
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return signature;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`transaction ${signature} is not confirmed yet; call again to continue`);
}

export type ForceCloseResult =
  | { state: 'closing'; readyAt: string; transaction?: string }
  | { state: 'closed'; refundedAtomic: bigint; transaction: string }
  | { state: 'gone' };

/** Do the next step of a forced close, read from the chain: start it, wait, or
 *  finish it. Safe to repeat. */
export async function forceClose(
  rpcUrl: string,
  network: string,
  signer: KeyPairSigner,
  channelId: string,
  seller: string,
): Promise<ForceCloseResult> {
  const rpc = createSolanaRpc(rpcUrl);
  const channel = address(channelId);
  const read = async () => {
    const { value } = await rpc.getAccountInfo(channel, { encoding: 'base64', commitment: 'confirmed' }).send();
    return value && value.owner === PROGRAM ? decodeChannel(new Uint8Array(getBase64Encoder().encode(value.data[0]))) : null;
  };
  const c = await read();
  if (!c || c.status === CHANNEL_STATUS.distributed) return { state: 'gone' };
  if (c.payer !== signer.address) throw new Error(`channel ${channelId} belongs to another wallet`);

  const deadline = (s: ChannelState) => s.closureStartedAt + s.gracePeriod + CLOCK_MARGIN_SECS;
  const readyAt = (s: ChannelState) => new Date(deadline(s) * 1000).toISOString();
  if (c.status === CHANNEL_STATUS.closing && Date.now() / 1000 < deadline(c)) return { state: 'closing', readyAt: readyAt(c) };

  const { value: lamports } = await rpc.getBalance(signer.address, { commitment: 'confirmed' }).send();
  if (lamports < MIN_LAMPORTS) {
    throw new Error(
      `a forced close is paid by the agent itself: send at least ${Number(MIN_LAMPORTS) / 1e9} SOL to ${signer.address} and call again. The deposit is still the agent's.`,
    );
  }
  if (c.status === CHANNEL_STATUS.open) {
    const transaction = await send(rpc, signer, [requestCloseInstruction(channel, signer)]);
    return { state: 'closing', readyAt: readyAt((await read()) ?? c), transaction };
  }
  const { value: mint } = await rpc.getAccountInfo(c.mint, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (!mint) throw new Error(`mint ${c.mint} not found`);
  const distribute = await distributeInstruction(channel, c, address(seller), mint.owner, network);
  const steps = c.status === CHANNEL_STATUS.closing ? [sealInstruction(channel), distribute] : [distribute];
  const transaction = await send(rpc, signer, steps);
  return { state: 'closed', refundedAtomic: c.deposit - c.settled, transaction };
}
