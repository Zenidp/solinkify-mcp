import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { textResult, type ToolContext } from '../context.js';
import { quote, remainingAtomic, toUsd, type Offer, type RequestSpec } from '../x402.js';

/** Most of a response body handed back to the model. */
const MAX_BODY_CHARS = 100_000;

const requestShape = {
  url: z.string().url().describe('The URL to fetch.'),
  method: z.string().optional().describe('HTTP method. Default GET, or POST when a body is given.'),
  headers: z.record(z.string()).optional().describe('Extra request headers, e.g. {"content-type": "application/json"}.'),
  body: z.string().optional().describe('Request body as text, e.g. a JSON string for a model API.'),
};

function offerView(o: Offer) {
  return {
    scheme: o.scheme,
    price_usd: o.usd,
    pay_to: o.payTo,
    network: o.network,
    ...(o.minDepositUsd !== undefined ? { min_deposit_usd: o.minDepositUsd } : {}),
  };
}

async function readBody(res: Response): Promise<{ body: string; truncated: boolean }> {
  const text = await res.text();
  return text.length > MAX_BODY_CHARS
    ? { body: text.slice(0, MAX_BODY_CHARS), truncated: true }
    : { body: text, truncated: false };
}

/** Why a paid retry was still refused: the body's machine-readable error
 *  (e.g. payer_channel_limit_reached) is more specific than the header's. */
function refusalReason(res: Response, body: string): string | undefined {
  try {
    const err = (JSON.parse(body) as { error?: unknown }).error;
    if (typeof err === 'string' && err) return err;
  } catch {
    // not JSON: fall through to the header
  }
  const header = res.headers.get('payment-required');
  if (!header) return undefined;
  try {
    return (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { error?: string }).error;
  } catch {
    return undefined;
  }
}

export function registerX402Tools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'x402_quote',
    {
      description:
        'Ask what a URL costs without paying. Sends the request once, unpaid, and reads the x402 offer: the price per request in USD, the scheme, who gets paid, and whether it fits your spending caps. Free URLs come back as needs_payment: false. Never moves money and needs no wallet.',
      inputSchema: requestShape,
    },
    async ({ url, method, headers, body }) => {
      const q = await quote(url, { method, headers, body }, ctx.config);
      if (q.status !== 402) {
        await q.response?.body?.cancel().catch(() => undefined);
        return textResult({ url, needs_payment: false, status: q.status });
      }
      const best = q.payable[0];
      return textResult({
        url,
        needs_payment: true,
        payable: q.payable.map(offerView),
        ...(q.other.length > 0 ? { not_payable_here: q.other.map(offerView) } : {}),
        fits_caps: best
          ? best.usd <= ctx.config.maxPaymentUsd && best.usd <= ctx.guard.remainingToday()
          : false,
        remaining_today_usd: ctx.guard.remainingToday(),
        ...(q.error ? { server_message: q.error } : {}),
      });
    },
  );

  server.registerTool(
    'x402_fetch',
    {
      description:
        "Fetch a URL and pay for it if it asks for an x402 payment (USDC on Solana). Free URLs are fetched as usual. A paid request is refused before any money moves when it costs more than max_price_usd, the per-payment cap or today's remaining budget. With batch-settlement the first payment to a seller locks a small deposit in a payment channel the agent owns; later requests to that seller need no transaction, and x402_refund returns the unused deposit. A server that fails to answer (4xx/5xx) is normally not paid. Returns the status, whether a payment was made, its price and the response body.",
      inputSchema: {
        ...requestShape,
        max_price_usd: z.number().positive().optional().describe('Refuse if one request costs more than this (USD).'),
      },
    },
    async ({ url, method, headers, body, max_price_usd }) => {
      const spec: RequestSpec = { method, headers, body };
      const q = await quote(url, spec, ctx.config);
      if (q.status !== 402 && q.response) {
        const read = await readBody(q.response);
        return textResult({ url, status: q.status, paid: false, ...read });
      }
      if (q.payable.length === 0) {
        throw new Error(
          `Refusing ${url}: no offer this agent can pay on ${ctx.config.network}` +
            (q.other.length > 0 ? ` (offered: ${q.other.map((o) => `${o.scheme} on ${o.network}`).join(', ')})` : '') +
            (q.error ? `. Server: ${q.error}` : ''),
        );
      }
      const cheapest = q.payable.reduce((a, b) => (b.usd < a.usd ? b : a));
      if (max_price_usd !== undefined && cheapest.usd > max_price_usd) {
        throw new Error(`Refusing ${url}: $${cheapest.usd} per request exceeds max_price_usd $${max_price_usd}`);
      }
      const paid = await ctx.payer.exclusive(async () => {
        ctx.guard.check(cheapest.usd, url);
        const maxUsd = Math.min(max_price_usd ?? Infinity, ctx.config.maxPaymentUsd, ctx.guard.remainingToday());
        const affordable = q.payable.filter((o) => o.usd <= maxUsd);
        if (affordable.every((o) => o.scheme === 'batch-settlement' && (o.minDepositUsd ?? 0) > ctx.config.maxDepositUsd)) {
          const need = Math.min(...affordable.map((o) => o.minDepositUsd ?? 0));
          throw new Error(
            `Refusing ${url}: the seller requires a $${need} channel deposit, above SOLINKIFY_MAX_DEPOSIT_USD=$${ctx.config.maxDepositUsd}`,
          );
        }
        const result = await ctx.payer.pay(url, spec, { maxUsd, maxDepositUsd: ctx.config.maxDepositUsd });
        if (result.settled && result.offer) ctx.guard.record(result.offer.usd);
        return result;
      });
      const offer = paid.offer;
      const read = await readBody(paid.response);
      const refusal = paid.response.status === 402 ? refusalReason(paid.response, read.body) ?? paid.errorReason : undefined;
      return textResult({
        url,
        status: paid.response.status,
        paid: paid.settled,
        price_usd: paid.settled && offer ? offer.usd : 0,
        ...(offer ? { scheme: offer.scheme, pay_to: offer.payTo } : {}),
        ...(paid.transaction ? { transaction: paid.transaction } : {}),
        ...(refusal ? { refused_because: refusal } : {}),
        remaining_today_usd: ctx.guard.remainingToday(),
        content_type: paid.response.headers.get('content-type'),
        ...read,
      });
    },
  );

  server.registerTool(
    'x402_channels',
    {
      description:
        "List this agent's open payment channels (batch-settlement): the seller, the deposit, how much of it has been charged and how much is left. The remaining deposit is still the agent's; x402_refund gets it back. Never moves money.",
      inputSchema: {},
    },
    async () => {
      const list = await ctx.payer.openChannels();
      const channels = list.map((r) => {
        return {
          channel_id: r.channelId,
          seller: r.channelConfig.receiver,
          deposit_usd: toUsd(r.deposit),
          charged_usd: toUsd(r.chargedCumulativeAmount),
          remaining_usd: toUsd(remainingAtomic(r)),
          ...(r.pending ? { payment_in_flight: true } : {}),
        };
      });
      return textResult({
        network: ctx.config.network,
        channels,
        locked_usd: toUsd(list.reduce((s, r) => s + remainingAtomic(r), 0n)),
      });
    },
  );

  server.registerTool(
    'x402_refund',
    {
      description:
        "Close a payment channel and return its unused deposit to the agent wallet. Pass any URL of the seller that x402_fetch paid before. If that site is gone, pass `seller` instead (the address from x402_channels): the x402 service closes the channel without the site. If that service is gone too, add `force: true`: the agent closes the channel on-chain by itself, in two calls, the second after the grace period of the channel (24 hours with Solinkify's service), and pays the network fee in SOL (about 0.00003). Otherwise spends nothing.",
      inputSchema: {
        url: z.string().url().optional().describe('A URL of the seller whose channel should be closed.'),
        seller: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/).optional().describe('The seller address, when its site no longer answers.'),
        force: z.boolean().optional().describe('Last resort, with seller: close on-chain without the x402 service. Call again at ready_at to finish.'),
      },
    },
    async ({ url, seller, force }) => {
      if ((url === undefined) === (seller === undefined)) throw new Error('Pass either url or seller.');
      if (force) {
        if (seller === undefined) throw new Error('force needs the seller address from x402_channels.');
        const r = await ctx.payer.forceClose(seller);
        if (r.state === 'closing') {
          return textResult({
            seller,
            success: false,
            state: 'closing',
            ready_at: r.readyAt,
            ...(r.transaction ? { transaction: r.transaction } : {}),
            next: 'Call x402_refund again with the same arguments at ready_at to get the deposit back.',
          });
        }
        if (r.state === 'gone') {
          return textResult({ seller, success: true, note: 'This channel had already closed; its unused deposit went back to the wallet then.' });
        }
        return textResult({ seller, success: true, refunded_usd: toUsd(r.refundedAtomic), transaction: r.transaction });
      }
      const result = await ctx.payer.refund(url !== undefined ? { url } : { seller: seller as string });
      return textResult({
        ...(url !== undefined ? { url } : { seller }),
        success: result.success,
        ...(result.alreadyClosed ? { note: 'This channel had already closed; its unused deposit went back to the wallet then.' } : {}),
        ...(result.refundedUsd !== undefined && result.success ? { refunded_usd: result.refundedUsd } : {}),
        ...(result.transaction ? { transaction: result.transaction } : {}),
        ...(result.errorReason ? { error: result.errorReason } : {}),
      });
    },
  );
}
