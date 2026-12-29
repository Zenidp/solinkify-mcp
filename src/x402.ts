// Paying x402 v2 resources on Solana with the official SDK.
//
// - quote(): one unpaid request, the 402 offer decoded (nothing is spent);
// - Payer: the official x402 client with the batch-settlement and exact
//   schemes, registered on ONE network (the configured cluster), spend caps
//   enforced by the SDK and again by SpendGuard, channel records in a file.
import type { KeyPairSigner } from '@solana/kit';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { BatchSvmScheme } from '@x402/svm/batch-settlement/client';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { FileChannelStorage, type BatchClientChannelRecord } from './channel-store.js';
import { closedChannelKeys } from './closed-channels.js';
import type { McpConfig } from './config.js';
import { forceClose, type ForceCloseResult } from './force-close.js';
import { SERVER_VERSION } from './version.js';

/** USDC and the other Solana stablecoins the SDK knows use 6 decimals. */
const DECIMALS = 6;
/** The SDK refuses a deposit multiplier below this. */
const MIN_DEPOSIT_MULTIPLIER = 3;
const SUPPORTED_SCHEMES = ['batch-settlement', 'exact'];
const REQUEST_TIMEOUT_MS = 60_000;

/** Names this client as a paying agent. Gate (and any site reading the
 *  User-Agent) then answers with the x402 offer instead of treating the request
 *  as a person: a content-mode site shows people a JavaScript check this
 *  client cannot pass, so without it an agent willing to pay could not. */
export const AGENT_USER_AGENT = `Solinkify-AI-Agent/${SERVER_VERSION} (@solinkify/mcp; +https://solinkify.com/agentic)`;

/** fetch that sends AGENT_USER_AGENT unless the caller set a User-Agent. */
export const agentFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  if (input instanceof Request) {
    input.headers.forEach((v, k) => { if (!headers.has(k)) headers.set(k, v); });
  }
  if (!headers.has('user-agent')) headers.set('user-agent', AGENT_USER_AGENT);
  return fetch(input, { ...init, headers });
};

export const toUsd = (atomic: string | bigint): number => Number(atomic) / 10 ** DECIMALS;

/** The key the batch-settlement client stores a channel under (SDK 2.35
 *  BatchSvmScheme.channelKey, with the terms read from the offer). */
export function channelKey(r: PaymentRequirements): string {
  const extra = r.extra ?? {};
  return [
    r.network,
    r.asset,
    r.payTo,
    extra['feePayer'] ?? '',
    extra['withdrawDelay'] ?? '',
    extra['receiverAuthorizer'] ?? '',
    extra['voucherSigner'] ?? 'client',
    extra['operator'] ?? '',
  ].join(':');
}

/** Deposit still unspent in a channel record, in atomic units (never negative). */
export function remainingAtomic(r: { deposit: string; chargedCumulativeAmount: string }): bigint {
  const left = BigInt(r.deposit) - BigInt(r.chargedCumulativeAmount);
  return left > 0n ? left : 0n;
}

export interface Offer {
  scheme: string;
  network: string;
  amountAtomic: string;
  usd: number;
  asset: string;
  payTo: string;
  /** batch-settlement: smallest deposit the server accepts, in USD. */
  minDepositUsd?: number;
}

export interface Quote {
  /** Status of the unpaid request. */
  status: number;
  /** The unpaid response, when no payment was asked for (status != 402). */
  response?: Response;
  /** Offers this agent can pay (its network, a supported scheme), in the server's order. */
  payable: Offer[];
  /** Offers on other networks or schemes, for the explanation. */
  other: Offer[];
  resource?: string;
  /** The server's reason, e.g. why a previous payment was refused. */
  error?: string;
}

export interface RequestSpec {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export function requestInit(spec: RequestSpec): RequestInit {
  return {
    method: spec.method ?? (spec.body !== undefined ? 'POST' : 'GET'),
    headers: spec.headers,
    body: spec.body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
}

function toOffer(a: {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  extra?: Record<string, unknown>;
}): Offer {
  const minDeposit = a.extra?.['minDeposit'];
  return {
    scheme: a.scheme,
    network: a.network,
    amountAtomic: a.amount,
    usd: toUsd(a.amount),
    asset: a.asset,
    payTo: a.payTo,
    ...(typeof minDeposit === 'string' && /^\d+$/.test(minDeposit) ? { minDepositUsd: toUsd(minDeposit) } : {}),
  };
}

/** Send the request without paying and read the offer. Spends nothing. */
export async function quote(url: string, spec: RequestSpec, config: McpConfig): Promise<Quote> {
  const res = await agentFetch(url, requestInit(spec));
  if (res.status !== 402) return { status: res.status, response: res, payable: [], other: [] };
  const header = res.headers.get('payment-required');
  await res.body?.cancel().catch(() => undefined);
  if (!header) return { status: 402, payable: [], other: [], error: 'no PAYMENT-REQUIRED header (not x402 v2)' };
  const required = decodePaymentRequiredHeader(header);
  const offers = required.accepts.map(toOffer);
  return {
    status: 402,
    payable: offers.filter((o) => o.network === config.network && SUPPORTED_SCHEMES.includes(o.scheme)),
    other: offers.filter((o) => o.network !== config.network || !SUPPORTED_SCHEMES.includes(o.scheme)),
    resource: required.resource?.url,
    error: required.error,
  };
}

/** Any price does for a refund: it charges nothing. */
const REFUND_PRICE_ATOMIC = '1000';

/** A fetch that puts the request to the x402 service the way the seller's Gate
 *  would, and answers with what that Gate would have sent back. A refund can
 *  only return the deposit to the payer who signed it, so this needs nothing
 *  from the seller. */
function serviceFetch(service: string, seller: string): typeof fetch {
  return async (_input, init) => {
    const res = await agentFetch(`${service}/v1/gate/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        request: { method: 'GET', url: `${service}/`, headers: Object.fromEntries(new Headers(init?.headers)) },
        seller: { payTo: seller, price: REFUND_PRICE_ATOMIC },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return res;
    const out = (await res.json()) as {
      type?: string;
      headers?: Record<string, string>;
      response?: { status: number; headers?: Record<string, string> };
    };
    if (out.type === 'paid') return new Response(null, { status: 200, headers: out.headers });
    if (out.response) return new Response(null, { status: out.response.status, headers: out.response.headers });
    throw new Error(`unexpected answer from ${service}`);
  };
}

export interface PaidResult {
  response: Response;
  /** The offer the SDK paid against, when it signed a payment. */
  offer?: Offer;
  /** True when the server reports a settled (or committed) payment. */
  settled: boolean;
  transaction?: string;
  errorReason?: string;
}

/** The paying side: built on first use, then reused (channels stay warm). */
export class Payer {
  readonly storage: FileChannelStorage;
  private queue: Promise<unknown> = Promise.resolve();
  /** Limits of the payment in progress (payments run one at a time). */
  private limits?: { maxUsd: number; maxDepositUsd: number };
  private selected?: Offer;
  private built?: Promise<{
    signer: KeyPairSigner;
    batch: BatchSvmScheme;
    pay: typeof fetch;
  }>;

  constructor(
    private readonly config: McpConfig,
    private readonly loadSigner: () => Promise<KeyPairSigner>,
  ) {
    this.storage = new FileChannelStorage(config.channelsPath);
  }

  private build() {
    this.built ??= (async () => {
      const signer = await this.loadSigner();
      const { config } = this;
      // The SDK caps a deposit at maxAmountPerPayment × depositMultiplier;
      // size the multiplier so that cap is the configured deposit ceiling.
      const depositMultiplier = Math.max(
        MIN_DEPOSIT_MULTIPLIER,
        Math.floor(config.maxDepositUsd / config.maxPaymentUsd),
      );
      const batch = new BatchSvmScheme(signer, {
        rpcUrl: config.rpcUrl,
        channelStorage: this.storage,
        // A first payment whose receipt got lost leaves no record here. Look for
        // the channel on-chain before putting down a second deposit.
        discoverChannels: true,
        depositPolicy: { depositMultiplier },
      });
      // The SDK has already dropped offers it cannot pay or that exceed the
      // spend controls; this picks the cheapest one inside the caller's limits
      // and remembers it, so the price recorded is the price actually signed.
      const select = (_v: number, accepts: PaymentRequirements[]): PaymentRequirements => {
        const limits = this.limits;
        const fits = accepts
          .map((a) => ({ a, o: toOffer(a) }))
          .filter(({ o }) => !limits || o.usd <= limits.maxUsd)
          .filter(({ o }) => !limits || o.scheme !== 'batch-settlement' || (o.minDepositUsd ?? 0) <= limits.maxDepositUsd)
          .sort((x, y) => x.o.usd - y.o.usd);
        const pick = fits[0];
        if (!pick) throw new Error('no offer fits the price and deposit limits');
        this.selected = pick.o;
        return pick.a;
      };
      const client = new x402Client(select).setSpendControls({ maxAmountPerPayment: `$${config.maxPaymentUsd}` });
      const network = config.network as `${string}:${string}`;
      client.register(network, batch);
      client.register(network, new ExactSvmScheme(signer, { rpcUrl: config.rpcUrl }));
      return { signer, batch, pay: wrapFetchWithPayment(agentFetch, client) };
    })();
    return this.built;
  }

  /** Records of channels still open. Shows every record when the chain cannot
   *  be read. Changes nothing, so it may run beside a payment. */
  async openChannels(): Promise<BatchClientChannelRecord[]> {
    const all = this.storage.all();
    const closed = await closedChannelKeys(this.config.rpcUrl, all).catch((): string[] => []);
    return Object.entries(all).filter(([key]) => !closed.includes(key)).map(([, r]) => r);
  }

  /** Forget channels that closed without us; returns their records by key.
   *  Call it inside exclusive(). An unreadable chain forgets nothing. */
  private async dropClosed(): Promise<Record<string, BatchClientChannelRecord>> {
    const all = this.storage.all();
    const dropped: Record<string, BatchClientChannelRecord> = {};
    for (const key of await closedChannelKeys(this.config.rpcUrl, all).catch((): string[] => [])) {
      await this.storage.delete(key);
      dropped[key] = all[key]!;
    }
    if (Object.keys(dropped).length > 0) this.built = undefined; // the scheme remembers channels too
    return dropped;
  }

  /** Take the next step of closing the channel to `seller` on-chain, with no
   *  help from the seller or an x402 service. The agent pays the network fee. */
  forceClose(seller: string): Promise<ForceCloseResult> {
    return this.exclusive(async () => {
      const found = Object.entries(this.storage.all()).find(([, r]) => r.channelConfig.receiver === seller);
      if (!found) throw new Error(`no channel to ${seller}. x402_channels lists the open ones.`);
      const [key, record] = found;
      const { signer } = await this.build();
      const { rpcUrl, network } = this.config;
      const result = await forceClose(rpcUrl, network, signer, record.channelId, seller);
      if (result.state === 'closed') {
        await this.storage.delete(key);
        this.built = undefined;
      } else if (result.state === 'gone' && !(key in (await this.dropClosed()))) {
        // One missing read is no proof: keep the record of a deposit that may still be there.
        throw new Error(`channel ${record.channelId} is not visible on-chain right now. Its record is kept; call again in a few minutes.`);
      }
      return result;
    });
  }

  async address(): Promise<string> {
    return (await this.build()).signer.address;
  }

  /** Run `fn` after every earlier exclusive section has finished, so a
   *  budget check and the payment it guards cannot interleave with another. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Pay for and fetch `url` (the SDK answers the 402 and retries). Call it
   *  inside exclusive(): the limits apply to this payment only. */
  async pay(url: string, spec: RequestSpec, limits: { maxUsd: number; maxDepositUsd: number }): Promise<PaidResult> {
    const first = await this.payOnce(url, spec, limits);
    // Refused, so nothing was charged. If the channel it was signed on has
    // closed meanwhile, forget it and pay once more from a new one.
    if (first.settled || first.response.status !== 402 || first.offer?.scheme !== 'batch-settlement') return first;
    const payTo = first.offer.payTo;
    const dropped = Object.values(await this.dropClosed());
    if (!dropped.some((r) => r.channelConfig.receiver === payTo)) return first;
    await first.response.body?.cancel().catch(() => undefined);
    return this.payOnce(url, spec, limits);
  }

  private async payOnce(url: string, spec: RequestSpec, limits: { maxUsd: number; maxDepositUsd: number }): Promise<PaidResult> {
    const { pay } = await this.build();
    this.limits = limits;
    this.selected = undefined;
    try {
      const response = await pay(url, requestInit(spec));
      const offer = this.selected;
      const header = response.headers.get('payment-response');
      if (!header) return { response, offer, settled: false };
      try {
        const settle = decodePaymentResponseHeader(header);
        return {
          response,
          offer,
          settled: settle.success === true && response.status < 400,
          transaction: settle.transaction || undefined,
          errorReason: settle.errorReason,
        };
      } catch {
        return { response, offer, settled: false };
      }
    } finally {
      this.limits = undefined;
    }
  }

  /** Close a channel and get the unused deposit back: through the seller at
   *  `url`, or, for a seller that is gone, by its address through the x402
   *  service that holds the channel.
   *
   *  The SDK (2.34, still in 2.35) leaves the closed channel in storage and in the scheme's
   *  memory, so a later payment to that seller would try a dead channel.
   *  After a successful refund the record is deleted under the SDK's own key
   *  and the scheme is rebuilt empty. */
  refund(target: { url: string } | { seller: string }) {
    return this.exclusive(async () => {
      const closed = await this.dropClosed();
      const { batch } = await this.build();
      const viaSeller = 'url' in target;
      const url = viaSeller ? target.url : this.config.x402Url;
      const send = viaSeller ? agentFetch : serviceFetch(this.config.x402Url, target.seller);
      let requirements: PaymentRequirements | undefined;
      let why = 'offers no batch-settlement payment';
      try {
        const probe = await send(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const header = probe.headers.get('payment-required');
        await probe.body?.cancel().catch(() => undefined);
        if (header) {
          requirements = decodePaymentRequiredHeader(header).accepts.find(
            (a) => a.scheme === 'batch-settlement' && a.network === this.config.network,
          );
        }
      } catch {
        why = 'does not answer';
      }
      if (!requirements) {
        throw new Error(
          viaSeller
            ? `${url} ${why} on ${this.config.network}. The deposit is still the agent's: call x402_refund with the seller address from x402_channels instead of the URL.`
            : `the x402 service ${url} ${why} on ${this.config.network}. The deposit is still the agent's; try again later, or add force: true to close the channel on-chain without it.`,
        );
      }
      const key = channelKey(requirements);
      const gone = closed[key];
      if (gone) return { success: true, alreadyClosed: true, refundedUsd: toUsd(remainingAtomic(gone)) };
      const before = await this.storage.get(key);
      if (!before && !viaSeller) {
        throw new Error(`no channel to ${target.seller} that ${url} can close. x402_channels lists the open ones.`);
      }
      const result = await batch.refund(url, { requirements, fetch: send }).catch(async (err: unknown) => {
        // The last receipt got lost, so the record here is a payment behind.
        // The chain catches up once the service has claimed that payment.
        if (!before || !String(err).includes('close_state')) throw err;
        await this.storage.delete(key);
        this.built = undefined;
        try {
          return await (await this.build()).batch.refund(url, { requirements, fetch: send });
        } catch {
          await this.storage.set(key, before);
          this.built = undefined;
          throw new Error('The last payment on this channel is still being collected. Nothing is lost: call x402_refund again in about a minute.');
        }
      });
      if (result.success) {
        await this.storage.delete(key);
        this.built = undefined;
      }
      return {
        success: result.success,
        transaction: result.transaction,
        errorReason: result.errorReason,
        alreadyClosed: false,
        refundedUsd: before ? toUsd(remainingAtomic(before)) : undefined,
      };
    });
  }
}
