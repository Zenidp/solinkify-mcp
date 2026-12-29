# @solinkify/mcp

MCP (Model Context Protocol) server that lets an AI agent (Claude Desktop,
Claude Code, Cursor, or any MCP host) **pay for x402 resources on Solana in
USDC**, with hard spending caps. It speaks the official x402 v2 protocol and
pays any server that offers the `batch-settlement` or `exact` scheme: model
APIs, data feeds, paywalled pages, whether they run Solinkify Gate or not.

With `batch-settlement`, the first payment to a seller locks a small deposit in
a payment channel that the agent owns (Solana Foundation payment-channels
program). Every later request to that seller is paid with a signed voucher:
no transaction, no wallet prompt, typically under a second. The unused deposit
comes back with `x402_refund`, or by itself once the channel sits idle.

[![solinkify-mcp on Glama](https://glama.ai/mcp/servers/Zenidp/solinkify-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Zenidp/solinkify-mcp)

On [Glama](https://glama.ai/mcp/servers/Zenidp/solinkify-mcp) you can browse the
tools, check the quality score, and try the server online before installing it.

## Quick start

Add to your MCP host config (e.g. Claude Desktop `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "solinkify": {
      "command": "npx",
      "args": ["-y", "@solinkify/mcp"],
      "env": {
        "SOLINKIFY_WALLET_PATH": "/path/to/agent-keypair.json",
        "SOLINKIFY_NETWORK": "devnet",
        "SOLINKIFY_MAX_PAYMENT_USD": "0.1",
        "SOLINKIFY_DAILY_CAP_USD": "5"
      }
    }
  }
}
```

The wallet is a standard Solana JSON keypair (`solana-keygen new -o agent-keypair.json`)
holding USDC. It needs no SOL: the seller's facilitator pays the network fees.

The wallet is optional at startup: the server connects and lists its tools
without one, and `x402_quote` works as is. Only the tools that spend or read
the wallet ask for it, in the tool result.

### Docker

```bash
docker build -t solinkify-mcp .
docker run -i --rm solinkify-mcp                         # starts, tools listed
docker run -i --rm -v "$PWD/agent-keypair.json:/wallet.json:ro" \
  -v solinkify-state:/home/node/.solinkify \
  -e SOLINKIFY_WALLET_PATH=/wallet.json solinkify-mcp    # able to pay
```

`-i` is required: stdin and stdout carry the MCP protocol. Keep the state
volume: it holds the channel records (see below).

## Tools

| Tool | What it does | Moves money |
|---|---|---|
| `x402_quote` | Sends the request once, unpaid, and reads the x402 offer: price per request, scheme, seller, minimum deposit, and whether it fits the caps. | No |
| `x402_fetch` | Fetches a URL (any method, headers, body) and pays when it answers 402. Optional `max_price_usd`. Returns status, whether it paid, the price, the transaction if any, and the body (first 100 000 characters). | Yes |
| `x402_channels` | Lists open payment channels: seller, deposit, charged so far, remaining. | No |
| `x402_refund` | Closes a channel and returns the unused deposit to the wallet. Takes a URL of the seller, or the `seller` address when its site is gone. | Returns funds |
| `wallet_status` | Address, network, SOL, USDC, deposit locked in channels, caps, spent and remaining today. | No |

Calling a model API, for example:

```json
{
  "url": "https://api.example.com/v1/chat/completions",
  "headers": { "content-type": "application/json" },
  "body": "{\"model\":\"mini\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}",
  "max_price_usd": 0.01
}
```

A seller behind Solinkify Gate can price each model differently; the quote
reflects the model in the body. When the model fails to answer (4xx/5xx), a
seller on the Gate proxy, Fetch adapters or Python middleware does not charge.

Every request names the agent with the User-Agent
`Solinkify-AI-Agent/<version> (@solinkify/mcp; +https://solinkify.com/agentic)`,
so a site that tells people from bots answers with its x402 offer rather than a
browser check the agent could not pass. A `User-Agent` in `headers` replaces it.

## Spending limits

An LLM holds this wallet, so every payment passes these checks **before**
anything is signed, and a refusal names the limit that was hit:

- `SOLINKIFY_MAX_PAYMENT_USD`: most one request may cost (default 0.1). Also
  set as the x402 SDK's own spend control.
- `SOLINKIFY_DAILY_CAP_USD`: most spent per UTC day (default 5), counted per
  network, so devnet tests never use the mainnet budget.
- `max_price_usd` on the call, when the agent wants a tighter limit.
- `SOLINKIFY_MAX_DEPOSIT_USD`: largest deposit locked in one channel
  (default 1). A deposit is not spent: it stays the agent's until refunded.

Payments run one at a time, so two parallel tool calls cannot both pass the
same remaining budget. Only the network in `SOLINKIFY_NETWORK` is paid; offers
on other networks are listed as not payable.

## Getting a deposit back

The deposit is the agent's until it is charged. `x402_refund` returns the rest:

1. `{ "url": "…" }`, any URL of the seller: immediate.
2. `{ "seller": "…" }`, the address from `x402_channels`, when the site is gone:
   the x402 service closes the channel, also immediate.
3. `{ "seller": "…", "force": true }`, when that service is gone too: the agent
   closes the channel on Solana by itself. The first call starts it, a second one
   at `ready_at` (24 hours later with Solinkify's service) pays the deposit
   back. The wallet needs about 0.00003 SOL for this, the only time it needs any.

## Channel records

Channel records live in `~/.solinkify/x402-channels-<network>.json` (mode 600).
Keep this file: it is how a restarted agent goes on paying from the channel it
already funded. Without it the agent opens a new channel per seller, and a
facilitator may cap how many open channels one payer can hold (Solinkify's
allows 5). Abandoned channels close by themselves after the seller's idle
window and the deposit returns to the wallet. The agent notices that on its own:
the next payment to that seller opens a new channel.

On-chain channel discovery stays off: the channel file is the source of truth,
and discovery would add an RPC scan to every first payment to a seller. Since
`@x402/svm` 2.35.0 discovery does filter by seller (x402-foundation/x402#4714),
so it is safe in your own client if you prefer it.

## Environment

| Variable | Default | Purpose |
|---|---|---|
| `SOLINKIFY_WALLET_PATH` | none | JSON keypair file of the agent |
| `SOLINKIFY_WALLET_BS58` | none | Alternative: base58 secret key |
| `SOLINKIFY_NETWORK` | `devnet` | `devnet` or `mainnet` |
| `SOLANA_RPC_URL` | public RPC | Recommended: a private RPC (public ones rate-limit) |
| `SOLINKIFY_MAX_PAYMENT_USD` | `0.1` | Per-request cap |
| `SOLINKIFY_DAILY_CAP_USD` | `5` | Per-day cap |
| `SOLINKIFY_MAX_DEPOSIT_USD` | `1` | Per-channel deposit ceiling |
| `SOLINKIFY_X402_URL` | Solinkify's service for the network | Asked for the refund when a seller's site is gone |
| `SOLINKIFY_CHANNELS_PATH` | `~/.solinkify/x402-channels-<network>.json` | Channel records |
| `SOLINKIFY_SPEND_PATH` | `~/.solinkify/mcp-spend-<network>.json` | Daily spend record |

## Earlier versions

Versions before 0.4 no longer work: they used a payment service that is retired.
Install the latest one.

## Tests

```bash
npm test                       # MCP client against a fake x402 seller, no chain
```

MIT licensed.
