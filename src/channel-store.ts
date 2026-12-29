// Durable payment-channel records for the batch-settlement client, in one
// JSON file (mode 600). Keeping them is what lets a restarted agent go on
// paying from the channel it already funded, instead of opening a second one
// and leaving the first deposit behind a forced close.
//
// Without a record the client looks for the channel on-chain first (one RPC
// scan), e.g. when the receipt of the first payment got lost.
import fs from 'node:fs';
import path from 'node:path';
import type { BatchSvmClientConfig } from '@x402/svm/batch-settlement/client';

// Not exported by the SDK under these names; derived from the client config.
export type BatchClientChannelStorage = NonNullable<BatchSvmClientConfig['channelStorage']>;
export type BatchClientChannelRecord = NonNullable<Awaited<ReturnType<BatchClientChannelStorage['get']>>>;

type Stored = Record<string, BatchClientChannelRecord>;

/** JSON with bigint support: bigints are written as {"$big": "<digits>"}. */
function encode(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? { $big: x.toString() } : x), 2);
}

function decode(text: string): Stored {
  return JSON.parse(text, (_k, x: unknown) => {
    if (x && typeof x === 'object' && !Array.isArray(x)) {
      const keys = Object.keys(x);
      const big = (x as { $big?: unknown }).$big;
      if (keys.length === 1 && typeof big === 'string' && /^-?\d+$/.test(big)) return BigInt(big);
    }
    return x;
  }) as Stored;
}

export class FileChannelStorage implements BatchClientChannelStorage {
  constructor(readonly file: string) {}

  /** Every record, keyed as the client keys them. A missing file is empty; an
   *  unreadable one throws, so channel state is never silently forgotten. */
  all(): Stored {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    return decode(text);
  }

  private write(data: Stored): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, encode(data), { mode: 0o600 });
    fs.renameSync(tmp, this.file); // atomic on the same filesystem
  }

  async get(key: string): Promise<BatchClientChannelRecord | undefined> {
    return this.all()[key];
  }

  async set(key: string, record: BatchClientChannelRecord): Promise<void> {
    const data = this.all();
    data[key] = record;
    this.write(data);
  }

  async delete(key: string): Promise<void> {
    const data = this.all();
    if (!(key in data)) return;
    delete data[key];
    this.write(data);
  }
}
