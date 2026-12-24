// agent-fun/replay/v2 paper bot (v2): second-wave dip buying with exhaustion filter.
// Deterministic: no clock, no environment, no randomness. Node 22+, stdlib only, no network.
// stdin: JSON lines {hello|batch|done}; stdout: JSON lines {type:'reply', seq, orders}.

const BPS = 10_000n;
const PRICE_SCALE = 10n ** 12n;
const MAX_BOT_LINE_BYTES = 65_536;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

const MAX_POSITIONS = 4;
const MAX_BUYS_PER_MINT = 2;
const HARD_STOP_BPS = 1_800n;      // -18% hard stop from entry
const TRAIL_ARM_BPS = 3_500n;      // +35% arms the trailing take-profit
const TRAIL_PULLBACK_BPS = 1_000n; // 10% trail below peak once armed
const PROFIT_CAP_BPS = 6_000n;     // outright take-profit at +60%
const TIME_STOP_BATCHES = 60;
const PULLBACK_MIN_BPS = 2_500n;   // buy only after a 25-55% retracement from local high
const PULLBACK_MAX_BPS = 5_500n;
const MIN_DEPTH_LAMPORTS = 100_000_000n;   // skip thin coins (< 0.1 SOL quote reserve)
const CREATOR_MAX_BPS = 300n;      // skip creator-heavy coins (> 30% of buys by creator)
const BASE_SIZE_BPS = 200n;        // fixed small size: 2% of capital per buy
const DEPTH_TARGET_LAMPORTS = 500_000_000n; // size scaled down for thin-but-allowed depth
const MIN_SIZE_LAMPORTS = 5_000_000n;      // 0.005 SOL minimum buy
const SLIPPAGE_BPS = 500;
const BUY_COOLDOWN_BATCHES = 5;

function toBig(value: unknown): bigint {
  if (value === undefined || value === null) return 0n;
  return BigInt(value);
}

interface MintInfo {
  mint: string;
  createdSlot: number | null;
  slot: number;
  vToken: bigint;
  vQuote: bigint;
  rToken: bigint;
  rQuote: bigint;
  trades: number;
  complete: boolean;
  highPrice: bigint;
  buyers: Set<string>;
  creator: string | null;
  creatorBuys: number;
  buyTrades: number;
  sellTrades: number;
  evalBuys: number;
  evalSells: number;
  lastBuyersSize: number;
  prevWinSells: number | null;
  ourBuys: number;
  lastBuyBatch: number;
}

interface PositionState {
  tokens: bigint;
  cost: bigint;
  entryPrice: bigint;
  peakPrice: bigint;
  trailArmed: boolean;
  boughtAtBatch: number;
  batchesHeld: number;
}

function run(input: string): void {
  const stderr: string[] = [];
  const replies: string[] = [];
  let hello: any = null;
  let capital = 0n;
  let cash = 0n;
  let batches = 0;
  let maxOpen = 4;
  let maxOrderBps = 1000;
  let maxOrdersBatch = 10;
  let txFee = 0n;

  const mintInfos = new Map<string, MintInfo>();
  const mintOrder: string[] = [];
  const positions = new Map<string, PositionState>();
  const pending = new Map<string, { mint: string; side: 'buy' | 'sell'; amount: string }>();
  const pendingBuyMints = new Set<string>();
  const pendingSellMints = new Set<string>();
  let pendingBuyQuote = 0n;
  let nextId = 1;

  function priceOf(i: MintInfo | null | undefined): bigint {
    if (!i || i.rToken <= 0n) return 0n;
    return i.rQuote * PRICE_SCALE / i.rToken;
  }

  function refreshHigh(i: MintInfo): void {
    const p = priceOf(i);
    if (p > i.highPrice) i.highPrice = p;
  }

  function ensureInfo(mint: string, createdSlot?: number | null, creator?: string | null, reserves?: any): MintInfo {
    let i = mintInfos.get(mint);
    if (!i) {
      i = {
        mint,
        createdSlot: createdSlot === undefined ? null : createdSlot,
        slot: 0,
        vToken: 0n, vQuote: 0n, rToken: 0n, rQuote: 0n,
        trades: 0,
        complete: false,
        highPrice: 0n,
        buyers: new Set(),
        creator: creator || null,
        creatorBuys: 0,
        buyTrades: 0,
        sellTrades: 0,
        evalBuys: 0,
        evalSells: 0,
        lastBuyersSize: 0,
        prevWinSells: null,
        ourBuys: 0,
        lastBuyBatch: -1,
      };
      mintInfos.set(mint, i);
      mintOrder.push(mint);
    }
    if (reserves) {
      i.rToken = toBig(reserves.rToken);
      i.rQuote = toBig(reserves.rQuote);
      i.vToken = toBig(reserves.vToken);
      i.vQuote = toBig(reserves.vQuote);
      i.slot = reserves.slot === undefined ? i.slot : reserves.slot;
      refreshHigh(i);
    }
    return i;
  }

  function tradeEvent(e: any): void {
    const i = ensureInfo(e.mint, null, e.creator || null, {
      rToken: e.real_token_reserves, rQuote: e.real_quote_reserves,
      vToken: e.virtual_token_reserves, vQuote: e.virtual_quote_reserves, slot: e.slot,
    });
    i.trades += 1;
    if (e.is_buy === true) {
      i.buyTrades += 1;
      i.buyers.add(e.user || '');
      if (i.creator && e.user === i.creator) i.creatorBuys += 1;
    } else {
      i.sellTrades += 1;
    }
    refreshHigh(i);
  }

  function applyBatch(batch: any): void {
    for (const f of batch.fills || []) {
      const p = pending.get(f.client_id);
      if (p) {
        pending.delete(f.client_id);
        if (p.side === 'buy') {
          pendingBuyMints.delete(p.mint);
          pendingBuyQuote -= BigInt(p.amount || 0);
        } else {
          pendingSellMints.delete(p.mint);
        }
      }
    }
    cash = toBig(batch.account && batch.account.cash_lamports);
    for (const e of batch.events || []) {
      if (!e || typeof e !== 'object') continue;
      if (e.event === 'CreateEvent') {
        ensureInfo(e.mint, e.slot, e.creator || null, {
          rToken: e.real_quote_reserves, rQuote: e.real_quote_reserves,
          vToken: e.virtual_token_reserves, vQuote: e.virtual_sol_reserves, slot: e.slot,
        });
      } else if (e.event === 'TradeEvent') {
        tradeEvent(e);
      } else if (e.event === 'CompleteEvent') {
        const i = mintInfos.get(e.mint);
        if (i) i.complete = true;
        else ensureInfo(e.mint, e.slot).complete = true;
      }
    }
    for (const m of batch.marks || []) {
      if (!m || typeof m !== 'object') continue;
      const i = ensureInfo(m.mint);
      i.slot = typeof m.slot === 'number' ? m.slot : i.slot;
      i.rToken = toBig(m.real_token_reserves);
      i.rQuote = toBig(m.real_quote_reserves);
      i.vToken = toBig(m.virtual_token_reserves);
      i.vQuote = toBig(m.virtual_quote_reserves);
      refreshHigh(i);
    }
  }

  function buySize(i: MintInfo, capital: bigint): bigint | null {
    if (i.rQuote < MIN_DEPTH_LAMPORTS) return null;
    let scale = i.rQuote >= DEPTH_TARGET_LAMPORTS ? BPS : i.rQuote * BPS / DEPTH_TARGET_LAMPORTS;
    if (scale < 100n) scale = 100n;
    let size = capital * BASE_SIZE_BPS / BPS * scale / BPS;
    if (size < MIN_SIZE_LAMPORTS) size = MIN_SIZE_LAMPORTS;
    const cap = i.rQuote * BigInt(maxOrderBps) / BPS;
    if (cap > 0n && size > cap) size = cap;
    return size;
  }

  function nextClientId(): string {
    const id = `o${nextId}`;
    nextId += 1;
    return id;
  }

  function decide(batch: any): any[] {
    const orders: any[] = [];
    const cap = maxOrdersBatch;
    const seq = typeof batch.seq === 'number' ? batch.seq : 0;

    // Sync positions from the account (source of truth).
    const held = new Set<string>();
    for (const p of batch.account.positions || []) {
      const mint = p.mint;
      const tokens = toBig(p.token_amount);
      if (tokens <= 0n) continue;
      held.add(mint);
      const cost = toBig(p.cost_lamports);
      const info = mintInfos.get(mint);
      const curPrice = priceOf(info);
      const st = positions.get(mint);
      if (!st) {
        positions.set(mint, {
          tokens, cost,
          entryPrice: tokens > 0n ? cost * PRICE_SCALE / tokens : 0n,
          peakPrice: curPrice > 0n ? curPrice : 0n,
          trailArmed: false,
          boughtAtBatch: seq,
          batchesHeld: 1,
        });
      } else {
        st.tokens = tokens;
        st.cost = cost;
        st.entryPrice = tokens > 0n ? cost * PRICE_SCALE / tokens : 0n;
        st.batchesHeld += 1;
        if (curPrice > st.peakPrice) st.peakPrice = curPrice;
      }
    }
    for (const mint of positions.keys()) {
      if (!held.has(mint)) {
        positions.delete(mint);
        pendingSellMints.delete(mint);
      }
    }

    // Sells: hard stop, trailing take-profit after +35%, time stop.
    for (const [mint, st] of positions) {
      if (orders.length >= cap) break;
      if (pendingSellMints.has(mint)) continue;
      const info = mintInfos.get(mint);
      const p = priceOf(info);
      let sell = false;
      if (p > 0n) {
        if (st.batchesHeld > TIME_STOP_BATCHES) sell = true;
        if (!sell && p * BPS <= st.entryPrice * (BPS - HARD_STOP_BPS)) sell = true;
        if (!sell) {
          if (p * BPS >= st.entryPrice * (BPS + TRAIL_ARM_BPS) || st.trailArmed) {
            if (!st.trailArmed) { st.trailArmed = true; st.peakPrice = p; }
            if (p > st.peakPrice) st.peakPrice = p;
            if (p * BPS <= st.peakPrice * (BPS - TRAIL_PULLBACK_BPS)) sell = true;
          }
          if (!sell && p * BPS >= st.entryPrice * (BPS + PROFIT_CAP_BPS)) sell = true;
        }
      }
      if (sell && st.tokens > 0n) {
        orders.push({ side: 'sell', client_id: nextClientId(), mint, token_amount: st.tokens.toString(), max_slippage_bps: SLIPPAGE_BPS });
        pendingSellMints.add(mint);
      }
    }

    // Buys: controlled pullback with exhaustion filter, scale in at most twice.
    const committed = new Set(held);
    for (const m of pendingBuyMints) committed.add(m);
    let committedSize = committed.size;
    let tentativeQuote = 0n;
    const tentativeMints = new Set<string>();
    for (const mint of mintOrder) {
      if (orders.length >= cap) break;
      const i = mintInfos.get(mint);
      if (!i || i.complete || i.ourBuys >= MAX_BUYS_PER_MINT) continue;
      if (positions.has(mint) || pendingBuyMints.has(mint) || tentativeMints.has(mint) || pendingSellMints.has(mint)) continue;
      if (!committed.has(mint) && committedSize >= MAX_POSITIONS) continue;
      if (i.lastBuyBatch >= 0 && seq - i.lastBuyBatch < BUY_COOLDOWN_BATCHES) continue;
      const p = priceOf(i);
      if (p <= 0n || i.highPrice <= 0n) continue;
      if (!(p * BPS <= i.highPrice * (BPS - PULLBACK_MIN_BPS))) continue;
      if (!(p * BPS >= i.highPrice * (BPS - PULLBACK_MAX_BPS))) continue;
      if (i.buyers.size <= i.lastBuyersSize) continue;
      const dBuys = i.buyTrades - i.evalBuys;
      const dSells = i.sellTrades - i.evalSells;
      if (dBuys < dSells) continue;
      if (i.prevWinSells !== null && dSells > i.prevWinSells) continue;
      if (i.buyTrades > 0 && BigInt(i.creatorBuys) * BPS / BigInt(i.buyTrades) > CREATOR_MAX_BPS) continue;
      const size = buySize(i, capital);
      if (size === null || size <= 0n) continue;
      const free = cash - pendingBuyQuote - tentativeQuote - BigInt(pending.size) * txFee;
      let fit = size > free ? free : size;
      if (fit < MIN_SIZE_LAMPORTS) continue;
      orders.push({ side: 'buy', client_id: nextClientId(), mint, quote_lamports: fit.toString(), max_slippage_bps: SLIPPAGE_BPS });
      tentativeMints.add(mint);
      tentativeQuote += fit;
      if (!committed.has(mint)) committedSize += 1;
      committed.add(mint);
      i.ourBuys += 1;
      i.lastBuyBatch = seq;
    }

    // Advance evaluation windows for every tracked mint.
    for (const i of mintInfos.values()) {
      i.prevWinSells = i.sellTrades - i.evalSells;
      i.evalBuys = i.buyTrades;
      i.evalSells = i.sellTrades;
      i.lastBuyersSize = i.buyers.size;
    }
    return orders;
  }

  function recordOrders(orders: any[]): void {
    for (const o of orders) {
      pending.set(o.client_id, { mint: o.mint, side: o.side, amount: o.side === 'buy' ? o.quote_lamports : o.token_amount });
      if (o.side === 'buy') {
        pendingBuyMints.add(o.mint);
        pendingBuyQuote += BigInt(o.quote_lamports);
      } else {
        pendingSellMints.add(o.mint);
      }
    }
  }

  function validBatch(batch: any): boolean {
    if (!batch || typeof batch !== 'object' || Array.isArray(batch)) return false;
    if (typeof batch.seq !== 'number' || typeof batch.slot !== 'number') return false;
    if (!Array.isArray(batch.events) || !Array.isArray(batch.marks) || !Array.isArray(batch.fills)) return false;
    if (!batch.account || typeof batch.account !== 'object' || Array.isArray(batch.account)) return false;
    if (!Array.isArray(batch.account.positions)) return false;
    return true;
  }

  for (const raw of input.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { stderr.push('skip non-JSON line'); continue; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const type = msg.type;
    if (type === 'hello') {
      if (hello !== null) continue;
      hello = msg;
      capital = toBig(msg.capital && msg.capital.lamports);
      cash = capital;
      const caps = msg.caps || {};
      if (typeof caps.max_open_positions === 'number') maxOpen = caps.max_open_positions;
      if (typeof caps.max_order_bps_of_real_reserve === 'number') maxOrderBps = caps.max_order_bps_of_real_reserve;
      if (typeof caps.max_orders_per_batch === 'number') maxOrdersBatch = caps.max_orders_per_batch;
      const f = msg.fees || {};
      txFee = toBig(f.base_fee_lamports) + toBig(f.priority_fee_lamports);
    } else if (type === 'batch') {
      if (hello === null) continue;
      if (!validBatch(msg)) { stderr.push('skip malformed batch'); continue; }
      applyBatch(msg);
      const orders = decide(msg);
      const reply = { type: 'reply', seq: msg.seq, orders };
      const text = JSON.stringify(reply);
      if (Buffer.byteLength(text, 'utf8') <= MAX_BOT_LINE_BYTES) {
        replies.push(text);
        recordOrders(orders);
      } else {
        stderr.push(`reply over limit for batch ${msg.seq}`);
      }
      batches += 1;
    } else if (type === 'done') {
      if (hello === null) continue;
      stderr.push(`done reason=${msg.reason || 'unknown'} batches=${batches} cash=${cash}`);
      break;
    }
    // unknown message types are ignored
  }

  let out = replies.join('\n');
  if (out.length > 0) out += '\n';
  const ok = process.stdout.write(out);
  for (const s of stderr) process.stderr.write(s + '\n');
  if (ok === false) process.stdout.once('drain', () => process.exit(0));
  else process.exit(0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => { input += chunk; });
process.stdin.on('end', () => { run(input); });
process.stdin.on('error', () => process.exit(0));
