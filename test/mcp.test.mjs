// @solinkify/mcp through a real MCP stdio client against a fake x402 seller.
// Covers everything that happens before money moves: the tool list, quotes,
// and every refusal (price, caps, deposit, network). Paying for real is the
// devnet e2e (scripts/e2e-devnet.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SELLER = 'H9EvV8bRgRr1Rf3YfHyFTvWUeV3Uy5kgdkTP6VDRiVBi';

const offer = (amount, extra = {}) => ({
  scheme: 'batch-settlement',
  network: DEVNET,
  amount,
  asset: USDC_DEVNET,
  payTo: SELLER,
  maxTimeoutSeconds: 60,
  extra: { minDeposit: '100000', ...extra },
});

// path → accepts list (402) or null (free)
const ROUTES = {
  '/free': null,
  '/cheap': [offer('1000')],
  '/pricey': [offer('500000')],
  '/big-deposit': [offer('1000', { minDeposit: '5000000' })],
  '/mainnet-only': [{ ...offer('1000'), network: MAINNET }],
  '/two': [offer('4000'), { ...offer('2000'), scheme: 'exact', extra: {} }],
};

let server;
let base;
let home;
const hits = [];

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
  server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    // Like Gate in content mode: a JavaScript check for anything that is not
    // a known agent, the x402 offer for an agent that names itself.
    if (req.url === '/content' && !/solinkify-ai-agent/i.test(req.headers['user-agent'] ?? '')) {
      res.writeHead(403, { 'content-type': 'text/html', 'x-solinkify-challenge': '1' });
      return res.end('<html>Checking your browser…</html>');
    }
    if (req.url === '/v1/gate/process') {
      // The x402 service, asked without a payment: the offer comes back wrapped.
      const required = { x402Version: 2, error: 'payment required', resource: { url: base }, accepts: [offer('1000')] };
      res.writeHead(200, { 'content-type': 'application/json' });
      const headers = { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(required)).toString('base64') };
      return res.end(JSON.stringify({ type: 'payment-error', response: { status: 402, headers } }));
    }
    const accepts = req.url === '/content' ? [offer('1000')] : ROUTES[req.url];
    if (accepts === undefined) return res.writeHead(404).end();
    if (accepts === null) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ free: true }));
    }
    const required = { x402Version: 2, error: 'payment required', resource: { url: base + req.url }, accepts };
    res.writeHead(402, {
      'content-type': 'application/json',
      'payment-required': Buffer.from(JSON.stringify(required)).toString('base64'),
    });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

async function connect(env = {}) {
  const clean = { ...process.env };
  delete clean.SOLINKIFY_WALLET_PATH;
  delete clean.SOLINKIFY_WALLET_BS58;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../dist/cli.js', import.meta.url).pathname],
    env: { ...clean, HOME: home, SOLANA_RPC_URL: 'http://127.0.0.1:9', ...env },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'mcp-test', version: '0' });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { isError: r.isError ?? false, text, json };
  };
  return { client, call };
}

test('lists exactly the x402 tools', async () => {
  const { client } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['wallet_status', 'x402_channels', 'x402_fetch', 'x402_quote', 'x402_refund']);
  await client.close();
});

test('quote: free URL, paid URL, other network', async () => {
  const { client, call } = await connect();
  const free = await call('x402_quote', { url: base + '/free' });
  assert.equal(free.json.needs_payment, false);

  const cheap = await call('x402_quote', { url: base + '/cheap' });
  assert.equal(cheap.json.needs_payment, true);
  assert.equal(cheap.json.payable[0].price_usd, 0.001);
  assert.equal(cheap.json.payable[0].min_deposit_usd, 0.1);
  assert.equal(cheap.json.fits_caps, true);

  const pricey = await call('x402_quote', { url: base + '/pricey' });
  assert.equal(pricey.json.fits_caps, false); // 0.5 > default per-payment cap 0.1

  const main = await call('x402_quote', { url: base + '/mainnet-only' });
  assert.equal(main.json.payable.length, 0);
  assert.equal(main.json.not_payable_here[0].network, MAINNET);
  await client.close();
});

test('names itself as an agent, so a content-mode site offers payment', async () => {
  const { client, call } = await connect();
  const q = await call('x402_quote', { url: base + '/content' });
  assert.equal(q.json.needs_payment, true);
  assert.equal(q.json.payable[0].price_usd, 0.001);

  // A User-Agent set by the caller wins over the default.
  const own = await call('x402_quote', { url: base + '/content', headers: { 'User-Agent': 'Mozilla/5.0' } });
  assert.equal(own.json.needs_payment, false);
  assert.equal(own.json.status, 403);
  await client.close();
});

test('fetch: a free URL is fetched without a wallet', async () => {
  const { client, call } = await connect();
  const r = await call('x402_fetch', { url: base + '/free' });
  assert.equal(r.isError, false);
  assert.equal(r.json.paid, false);
  assert.equal(r.json.status, 200);
  assert.deepEqual(JSON.parse(r.json.body), { free: true });
  await client.close();
});

test('fetch: refusals happen before any payment', async () => {
  const { client, call } = await connect({ SOLINKIFY_MAX_PAYMENT_USD: '0.1', SOLINKIFY_MAX_DEPOSIT_USD: '1' });
  const cases = [
    [{ url: base + '/cheap', max_price_usd: 0.0005 }, /exceeds max_price_usd/],
    [{ url: base + '/pricey' }, /per-payment cap/],
    [{ url: base + '/big-deposit' }, /channel deposit.*SOLINKIFY_MAX_DEPOSIT_USD/],
    [{ url: base + '/mainnet-only' }, /no offer this agent can pay/],
  ];
  for (const [args, re] of cases) {
    hits.length = 0;
    const r = await call('x402_fetch', args);
    assert.equal(r.isError, true, args.url);
    assert.match(r.text, re);
    // Only the unpaid quote reached the seller: no payment was attempted.
    assert.deepEqual(hits, [`GET ${new URL(args.url).pathname}`]);
  }
  await client.close();
});

test('fetch: the daily cap refuses once today is spent (per cluster)', async () => {
  const day = new Date().toISOString().slice(0, 10);
  fs.mkdirSync(path.join(home, '.solinkify'), { recursive: true });
  fs.writeFileSync(path.join(home, '.solinkify', 'mcp-spend-devnet.json'), JSON.stringify({ date: day, spentUsd: 4.9995 }));
  const { client, call } = await connect({ SOLINKIFY_DAILY_CAP_USD: '5' });
  const r = await call('x402_fetch', { url: base + '/cheap' });
  assert.equal(r.isError, true);
  assert.match(r.text, /today's remaining budget/);
  await client.close();

  // The mainnet budget is a different file, untouched by devnet spend.
  const m = await connect({ SOLINKIFY_NETWORK: 'mainnet', SOLINKIFY_DAILY_CAP_USD: '5' });
  const q = await m.call('x402_quote', { url: base + '/cheap' });
  assert.equal(q.json.remaining_today_usd, 5);
  await m.client.close();
  fs.rmSync(path.join(home, '.solinkify', 'mcp-spend-devnet.json'));
});

test('spend guard: sums of prices carry no float noise', async () => {
  const { SpendGuard } = await import('../dist/guard.js');
  const guard = new SpendGuard(0.1, 1, path.join(home, 'spend.json'));
  for (let i = 0; i < 11; i++) guard.record(0.001);
  assert.equal(guard.spentToday(), 0.011);
  assert.equal(guard.remainingToday(), 0.989);
});

test('fetch: a payable offer without a wallet asks for one', async () => {
  const { client, call } = await connect();
  const r = await call('x402_fetch', { url: base + '/two' });
  assert.equal(r.isError, true);
  assert.match(r.text, /SOLINKIFY_WALLET_PATH/);
  await client.close();
});

test('refund: a seller that is gone is named by address, through the x402 service', async () => {
  const wallet = path.join(home, 'agent.json');
  const pair = crypto.generateKeyPairSync('ed25519');
  const seed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const pub = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  fs.writeFileSync(wallet, JSON.stringify([...seed, ...pub]));
  const { client, call } = await connect({ SOLINKIFY_WALLET_PATH: wallet, SOLINKIFY_X402_URL: base });

  const gone = await call('x402_refund', { url: 'http://127.0.0.1:9/' });
  assert.equal(gone.isError, true);
  assert.match(gone.text, /does not answer .*still the agent's.* seller address/);

  hits.length = 0;
  const none = await call('x402_refund', { seller: SELLER });
  assert.equal(none.isError, true);
  assert.match(none.text, /no channel to/);
  assert.deepEqual(hits, ['POST /v1/gate/process']);

  for (const args of [{}, { url: base, seller: SELLER }]) {
    const r = await call('x402_refund', args);
    assert.equal(r.isError, true);
    assert.match(r.text, /either url or seller/);
  }
  await client.close();
});

test('channels: empty store, then records with remaining deposit', async () => {
  const { client, call } = await connect();
  const empty = await call('x402_channels');
  assert.deepEqual(empty.json.channels, []);
  await client.close();

  const store = path.join(home, '.solinkify', 'x402-channels-devnet.json');
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(
    store,
    JSON.stringify({
      'k1': {
        channelId: 'CHAN1',
        channelConfig: { receiver: SELLER },
        deposit: '100000',
        chargedCumulativeAmount: '14000',
      },
    }),
  );
  const again = await connect();
  const listed = await again.call('x402_channels');
  assert.equal(listed.json.channels.length, 1);
  assert.equal(listed.json.channels[0].seller, SELLER);
  assert.equal(listed.json.channels[0].remaining_usd, 0.086);
  await again.client.close();
  fs.rmSync(store);
});

test('closed channels: only a missing account past the opening window counts', async () => {
  const { closedChannelKeys } = await import('../dist/closed-channels.js');
  const live = 'ET1h2N4KUJzZNXcnfDJhdjB8Je3SQt6x988zoVwV3iMX';
  const paidOut = 'DVhJNqGaHc2gETcaHwtkDJm6tQtcmAEjNUdeRe55Lpzc';
  let fail = false;
  const rpc = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const { id, params } = JSON.parse(raw);
    if (fail) return res.writeHead(500).end();
    const status = { [live]: 0, [paidOut]: 3 };
    const value = params[0].map((a) => (a in status ? { lamports: 1, owner: SELLER, data: [Buffer.from([1, 1, 255, status[a]]).toString('base64'), 'base64'], executable: false, rentEpoch: 0, space: 0 } : null));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { context: { slot: 1000 }, value } }));
  });
  await new Promise((r) => rpc.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${rpc.address().port}`;
  const record = (channelId, openSlot) => ({ channelId, channelConfig: { openSlot, receiver: SELLER }, deposit: '100000', chargedCumulativeAmount: '1000' });
  const records = {
    live: record(live, 10),
    paidOut: record(paidOut, 10),
    closed: record('CFnXYEQMXeDcpi5Afg7MQNVzsAk3MXir7hYVtrDFxjuA', 10),
    opening: record('CVWKDqNwwJACw5t5KxuB9PmTTjVHHpZU7dSzinR7f6Ad', 900),
  };
  assert.deepEqual(await closedChannelKeys(url, records), ['paidOut', 'closed']);
  fail = true;
  await assert.rejects(closedChannelKeys(url, records));
  rpc.closeAllConnections();
  rpc.close();
});

test('forced close: accounts, data and layout match the x402 SDK', async () => {
  const kit = await import('@solana/kit');
  const mine = await import('../dist/force-close.js');
  // The SDK does not export these, so find them in its bundle.
  const dir = new URL('../node_modules/@x402/svm/dist/esm/', import.meta.url);
  const sdk = {};
  for (const f of fs.readdirSync(dir).filter((n) => /^chunk-.*\.mjs$/.test(n))) {
    const m = await import(new URL(f, dir).href);
    for (const n of ['buildDistributeInstruction', 'getChannelDecoder', 'getPaymentChannelsTreasuryOwner']) if (m[n]) sdk[n] = m[n];
  }
  const [channel, payer, payee, rentPayer] = await Promise.all([1, 2, 3, 4].map(async () => (await kit.generateKeyPairSigner()).address));
  const token = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  for (const network of [DEVNET, MAINNET]) {
    assert.equal(mine.TREASURY[network], sdk.getPaymentChannelsTreasuryOwner(network));
    const ours = await mine.distributeInstruction(channel, { payer, payee, rentPayer, mint: USDC_DEVNET }, SELLER, token, network);
    const theirs = await sdk.buildDistributeInstruction({ channelId: channel, payer, payee, rentPayer, mint: USDC_DEVNET, network, tokenProgram: token, splits: [{ recipient: SELLER, bps: 10000 }] });
    assert.deepEqual(ours.accounts.map((a) => [a.address, a.role]), theirs.accounts.map((a) => [a.address, a.role]));
    assert.deepEqual([...ours.data], [...theirs.data]);
    assert.equal(ours.programAddress, theirs.programAddress);
  }
  const bytes = new Uint8Array(256).map((_, i) => (i * 7 + 3) % 251);
  bytes[0] = 1;
  const a = mine.decodeChannel(bytes);
  const b = sdk.getChannelDecoder().decode(bytes);
  assert.deepEqual(
    [a.status, a.deposit, a.settled, BigInt(a.closureStartedAt), a.gracePeriod, a.payer, a.payee, a.mint, a.rentPayer],
    [b.status, b.deposit, b.settlement.settled, BigInt(Number(b.closureStartedAt)), b.gracePeriod, b.payer, b.payee, b.mint, b.rentPayer],
  );
});

test('forced close: a channel the RPC does not show is only forgotten past the opening window', async () => {
  const kit = await import('@solana/kit');
  const { Payer } = await import('../dist/x402.js');
  const { FileChannelStorage } = await import('../dist/channel-store.js');
  const signer = await kit.generateKeyPairSigner();
  const rpc = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const { id, method, params } = JSON.parse(raw);
    const value = method === 'getMultipleAccounts' ? params[0].map(() => null) : null;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { context: { slot: 1000 }, value } }));
  });
  await new Promise((r) => rpc.listen(0, '127.0.0.1', r));
  const channelsPath = path.join(os.tmpdir(), `solinkify-force-${process.pid}.json`);
  const payer = new Payer(
    { rpcUrl: `http://127.0.0.1:${rpc.address().port}`, network: DEVNET, channelsPath, maxDepositUsd: 1, maxPaymentUsd: 0.1 },
    async () => signer,
  );
  const store = new FileChannelStorage(channelsPath);
  const record = (openSlot) => ({ channelId: 'CVWKDqNwwJACw5t5KxuB9PmTTjVHHpZU7dSzinR7f6Ad', channelConfig: { openSlot, receiver: SELLER }, deposit: '100000', chargedCumulativeAmount: '1000' });
  try {
    await store.set('k', record(900));
    await assert.rejects(payer.forceClose(SELLER), /record is kept/);
    assert.ok(await store.get('k'));
    await store.set('k', record(10));
    assert.deepEqual(await payer.forceClose(SELLER), { state: 'gone' });
    assert.equal(await store.get('k'), undefined);
  } finally {
    fs.rmSync(channelsPath, { force: true });
    rpc.closeAllConnections();
    rpc.close();
  }
});
