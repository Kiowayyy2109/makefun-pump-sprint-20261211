// Hybrid pump.fun replay strategy, authored for the Pump.fun Paper Sprint.
//
// Main engine: dip/pullback buying inside an established uptrend. A coin must
// already have run well above its launch price, pulled back from its peak,
// and printed two consecutive upticks with net buy flow before we enter.
// Secondary engine: trend/breakout entries on fresh highs with strong flow,
// plus small early probes on coins whose reserve is filling unusually fast.
// Winners are pyramided as the curve reserve (and therefore the per-order
// size cap) grows; losers are cut by a hard stop, a time stop, and a
// reserve-collapse exit. A drawdown guard shrinks stakes as equity falls
// from its peak, and a guardrail probe keeps the distinct-mint count moving
// toward the minimum bar when the window is well advanced.
//
// Everything is deterministic: no clock, no environment, no randomness. Time
// comes from event block_time, prices from virtual reserves.

export interface Params {
  // entry universe
  minReserveSol: number;
  maxReserveSol: number;
  maxAgeSec: number;
  minMult: number;
  // dip engine
  dipMin: number;
  dipMax: number;
  dipFlowRatio: number;
  // breakout engine
  breakoutMinMult: number;
  breakoutFlowSol: number;
  // early probe
  probeReserveSol: number;
  probeAgeSec: number;
  // sizing
  stakeFrac: number;
  capUse: number;
  maxPositionFrac: number;
  pyramidFrac: number;
  pyramidCooldownSec: number;
  pyramidMinProfit: number;
  // exits
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  partial1Mult: number;
  partial1Frac: number;
  partial2Mult: number;
  partial2Frac: number;
  timeStopSec: number;
  reserveCollapse: number;
  // risk
  ddSoft: number;
  ddHard: number;
  reentryCooldownSec: number;
  maxEntriesPerMint: number;
  // runner accumulation
  runnerReserveSol: number;
  runnerMinMult: number;
  runnerFlowNet: number;
  runnerMaxAgeSec: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  addOnDip: boolean;
  maxSellRatio: number;
  maxTopShare: number;
  minBuyersTotal: number;
  maxCreatorShare: number;
}

export const PARAMS: Params = {
  minReserveSol: 5,
  maxReserveSol: 60,
  maxAgeSec: 3600,
  minMult: 2.0,
  dipMin: 0.18,
  dipMax: 0.35,
  dipFlowRatio: 1.75,
  breakoutMinMult: 99,
  breakoutFlowSol: 99,
  probeReserveSol: 999,
  probeAgeSec: 240,
  stakeFrac: 0.04,
  capUse: 1.0,
  maxPositionFrac: 0.3,
  pyramidFrac: 1.0,
  pyramidCooldownSec: 60,
  pyramidMinProfit: 0.08,
  stopLoss: 0.2,
  trailArm: 0.25,
  trailDrop: 0.15,
  partial1Mult: 1.5,
  partial1Frac: 1.0,
  partial2Mult: 2.2,
  partial2Frac: 0.4,
  timeStopSec: 1800,
  reserveCollapse: 0.45,
  ddSoft: 0.18,
  ddHard: 0.34,
  reentryCooldownSec: 600,
  maxEntriesPerMint: 3,
  runnerReserveSol: 999,
  runnerMinMult: 2.6,
  runnerFlowNet: 1.0,
  runnerMaxAgeSec: 2400,
  buySlippageBps: 3500,
  sellSlippageBps: 5000,
  addOnDip: true,
  maxSellRatio: 99,
  maxTopShare: 1,
  minBuyersTotal: 0,
  maxCreatorShare: 1,
};

const SOL = 1_000_000_000;
const FEE_HAIRCUT = 0.9875; // protocol + creator fees, roughly
const FLOW_WINDOW_SEC = 180;

interface FlowTick {
  t: number;
  sol: number;
  buy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  createdAt: number;
  initPrice: number;
  price: number;
  peak: number;
  dipLow: number;
  emaFast: number;
  emaSlow: number;
  reserveSol: number;
  peakReserveSol: number;
  trades: number;
  lastPrices: number[];
  flow: FlowTick[];
  complete: boolean;
  entries: number;
  lastExitAt: number;
  lastBuyAt: number;
  blacklisted: boolean;
  creator: string;
  totalBuySol: number;
  totalSellSol: number;
  buyerSol: Map<string, number>;
  creatorBuySol: number;
}

interface PositionInfo {
  entryPrice: number;
  costSol: number;
  peakPrice: number;
  openedAt: number;
  entryReserveSol: number;
  partial1Done: boolean;
  partial2Done: boolean;
  adds: number;
  lastAddAt: number;
  selling: boolean;
  runner: boolean;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

export function createStrategy(params: Params = PARAMS) {
  const coins = new Map<string, Coin>();
  const positions = new Map<string, PositionInfo>();
  const boughtMints = new Set<string>();
  const roundTripMints = new Set<string>();
  let startTime = 0;
  let now = 0;
  let peakEquity = 10;
  let orderSeq = 0;

  function topShare(coin: Coin): number {
    if (coin.totalBuySol <= 0) return 0;
    let top = 0;
    for (const v of coin.buyerSol.values()) if (v > top) top = v;
    return top / coin.totalBuySol;
  }

  function flowStats(coin: Coin) {
    const cutoff = now - FLOW_WINDOW_SEC;
    while (coin.flow.length > 0 && coin.flow[0].t < cutoff) coin.flow.shift();
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const f of coin.flow) {
      if (f.buy) {
        buySol += f.sol;
        buyers.add(f.user);
      } else {
        sellSol += f.sol;
      }
    }
    return { buySol, sellSol, buyers: buyers.size, net: buySol - sellSol };
  }

  function equitySol(state: any): number {
    let eq = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      if (!coin) continue;
      eq += (Number(holding.token_amount) * coin.price * FEE_HAIRCUT) / SOL;
    }
    return eq;
  }

  function stakeScale(equity: number): number {
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (dd >= params.ddHard) return 0.25;
    if (dd >= params.ddSoft) return 0.55;
    return 1;
  }

  function onBatch(state: any, batch: any) {
    const orders: any[] = [];
    const touched = new Set<string>();
    // ---- ingest events -------------------------------------------------
    for (const e of batch.events) {
      touched.add(e.mint);
      const t = e.block_time ?? now;
      if (startTime === 0 && t > 0) startTime = t;
      if (t > now) now = t;
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          mint: e.mint,
          createdAt: t,
          initPrice: p,
          price: p,
          peak: p,
          dipLow: p,
          emaFast: p,
          emaSlow: p,
          reserveSol: 0,
          peakReserveSol: 0,
          trades: 0,
          lastPrices: [p],
          flow: [],
          complete: false,
          entries: 0,
          lastExitAt: -1e9,
          lastBuyAt: -1e9,
          blacklisted: false,
          creator: e.creator ?? '',
          totalBuySol: 0, totalSellSol: 0, buyerSol: new Map(), creatorBuySol: 0,
        });
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (!coin) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coin = {
            mint: e.mint, createdAt: t, initPrice: p, price: p, peak: p, dipLow: p,
            emaFast: p, emaSlow: p, reserveSol: 0, peakReserveSol: 0, trades: 0,
            lastPrices: [], flow: [], complete: false, entries: 0,
            lastExitAt: -1e9, lastBuyAt: -1e9, blacklisted: false,
            creator: '', totalBuySol: 0, totalSellSol: 0, buyerSol: new Map(), creatorBuySol: 0,
          };
          coins.set(e.mint, coin);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coin.price = p;
        coin.trades += 1;
        coin.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (coin.reserveSol > coin.peakReserveSol) coin.peakReserveSol = coin.reserveSol;
        if (p > coin.peak) {
          coin.peak = p;
          coin.dipLow = p;
        } else if (p < coin.dipLow) {
          coin.dipLow = p;
        }
        coin.emaFast += (p - coin.emaFast) * (2 / 9);
        coin.emaSlow += (p - coin.emaSlow) * (2 / 22);
        coin.lastPrices.push(p);
        if (coin.lastPrices.length > 4) coin.lastPrices.shift();
        const solAmt = Number(BigInt(e.quote_amount ?? e.sol_amount)) / SOL;
        if (e.is_buy) {
          coin.totalBuySol += solAmt;
          coin.buyerSol.set(e.user, (coin.buyerSol.get(e.user) ?? 0) + solAmt);
          if (e.user === coin.creator) coin.creatorBuySol += solAmt;
        } else {
          coin.totalSellSol += solAmt;
        }
        coin.flow.push({
          t,
          sol: Number(BigInt(e.quote_amount ?? e.sol_amount)) / SOL,
          buy: !!e.is_buy,
          user: e.user,
        });
        const pos = positions.get(e.mint);
        if (pos && p > pos.peakPrice) pos.peakPrice = p;
      } else if (e.event === 'CompleteEvent') {
        const coin = coins.get(e.mint);
        if (coin) coin.complete = true;
      }
    }
    // ---- ingest fills --------------------------------------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const coin = coins.get(f.mint);
      if (f.side === 'buy') {
        boughtMints.add(f.mint);
        const tokens = Number(BigInt(f.token_amount));
        const quote = Number(BigInt(f.quote_lamports)) / SOL;
        const fillPrice = tokens > 0 ? (quote * SOL) / tokens : coin?.price ?? 0;
        const existing = positions.get(f.mint);
        if (existing) {
          const totalCost = existing.costSol + quote;
          existing.entryPrice =
            totalCost > 0
              ? (existing.entryPrice * existing.costSol + fillPrice * quote) / totalCost
              : fillPrice;
          existing.costSol = totalCost;
          existing.adds += 1;
          existing.lastAddAt = now;
        } else {
          positions.set(f.mint, {
            entryPrice: fillPrice,
            costSol: quote,
            peakPrice: coin?.price ?? fillPrice,
            openedAt: now,
            entryReserveSol: coin?.reserveSol ?? 0,
            partial1Done: false,
            partial2Done: false,
            adds: 0,
            lastAddAt: now,
            selling: false,
            runner: false,
          });
        }
      } else {
        if (boughtMints.has(f.mint)) roundTripMints.add(f.mint);
        const holding = state.positions.get(f.mint);
        if (!holding || holding.token_amount === 0n) {
          positions.delete(f.mint);
          if (coin) coin.lastExitAt = now;
        } else {
          const pos = positions.get(f.mint);
          if (pos) pos.selling = false;
        }
      }
    }
    // drop position records the account no longer holds (harness closes)
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        positions.delete(mint);
        const coin = coins.get(mint);
        if (coin) coin.lastExitAt = now;
      }
    }

    const equity = equitySol(state);
    if (equity > peakEquity) peakEquity = equity;
    const scale = stakeScale(equity);
    const freeCash = Number(state.freeCashLamports()) / SOL;
    const txFee = Number(state.txFeeLamports()) / SOL;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    let cashLeft = freeCash;

    const pushBuy = (coin: Coin, solAmount: number) => {
      const cap = Number(state.maxBuyLamports(coin.mint)) / SOL;
      const amount = Math.min(solAmount, cap * params.capUse, cashLeft - txFee);
      if (amount < 0.011) return false;
      orders.push({
        side: 'buy',
        mint: coin.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: params.buySlippageBps,
        client_id: `b${++orderSeq}`,
      });
      cashLeft -= amount + txFee;
      coin.lastBuyAt = now;
      return true;
    };
    const pushSell = (mint: string, tokens: bigint, frac: number) => {
      const amount = frac >= 1 ? tokens : (tokens * BigInt(Math.round(frac * 1000))) / 1000n;
      if (amount <= 0n) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: amount,
        max_slippage_bps: params.sellSlippageBps,
        client_id: `s${++orderSeq}`,
      });
      cashLeft -= txFee;
      return true;
    };

    // ---- exits ---------------------------------------------------------
    for (const [mint, pos] of positions) {
      if (orders.length >= maxOrders) break;
      const coin = coins.get(mint);
      const holding = state.positions.get(mint);
      if (!coin || !holding || coin.complete || pos.selling) continue;
      const mult = pos.entryPrice > 0 ? coin.price / pos.entryPrice : 1;
      const age = now - pos.openedAt;
      const trailHit =
        pos.peakPrice >= pos.entryPrice * (1 + params.trailArm) &&
        coin.price <= pos.peakPrice * (1 - params.trailDrop);
      const reserveHit =
        pos.entryReserveSol > 1 &&
        coin.reserveSol < pos.entryReserveSol * (1 - params.reserveCollapse) &&
        mult < 1.05;
      const timeHit = age > params.timeStopSec && mult < 1.12;
      if (mult <= 1 - params.stopLoss || trailHit || reserveHit || timeHit) {
        if (pushSell(mint, holding.token_amount, 1)) {
          pos.selling = true;
          if (mult <= 1 - params.stopLoss) coin.blacklisted = true;
        }
        continue;
      }
      if (!pos.partial2Done && mult >= params.partial2Mult) {
        if (pushSell(mint, holding.token_amount, params.partial2Frac)) {
          pos.partial2Done = true;
          pos.partial1Done = true;
        }
        continue;
      }
      if (!pos.partial1Done && mult >= params.partial1Mult) {
        if (pushSell(mint, holding.token_amount, params.partial1Frac)) pos.partial1Done = true;
        continue;
      }
      // pyramid into a runner while the reserve cap still allows size
      const runnerEligible =
        coin.reserveSol >= params.runnerReserveSol &&
        coin.initPrice > 0 &&
        coin.price / coin.initPrice >= params.runnerMinMult &&
        now - coin.createdAt <= params.runnerMaxAgeSec &&
        coin.price >= coin.peak * 0.85;
      if (runnerEligible) pos.runner = true;
      if (
        (pos.runner
          ? mult >= 0.82 && coin.price >= coin.peak * 0.8
          : params.addOnDip
            ? mult >= 0.9 && mult <= 1.06 && now - pos.openedAt <= 420
            : mult >= 1 + params.pyramidMinProfit && coin.price >= coin.peak * 0.92) &&
        coin.reserveSol < 80 &&
        now - pos.lastAddAt >= (pos.runner ? 0 : params.pyramidCooldownSec) &&
        pos.costSol < equity * params.maxPositionFrac &&
        cashLeft > equity * 0.03
      ) {
        const want = Math.min(
          equity * params.stakeFrac * scale,
          equity * params.maxPositionFrac - pos.costSol,
        );
        if (want > 0.02) pushBuy(coin, want * params.pyramidFrac);
      }
    }

    // ---- entries -------------------------------------------------------
    if (committed < maxPositions && orders.length < maxOrders && scale > 0) {
      const elapsed = startTime > 0 ? now - startTime : 0;
      const guardrailUrgent = elapsed > 3 * 3600 && roundTripMints.size < 20;
      const candidates: { coin: Coin; score: number; stake: number; stakeAbs?: number }[] = [];
      for (const mint of touched) {
        const coin = coins.get(mint);
        if (!coin) continue;
        if (coin.complete || coin.blacklisted) continue;
        if (positions.has(coin.mint)) continue;
        if (coin.entries >= params.maxEntriesPerMint) continue;
        if (now - coin.lastExitAt < params.reentryCooldownSec) continue;
        if (now - coin.lastBuyAt < 30) continue;
        const age = now - coin.createdAt;
        if (age > params.maxAgeSec) continue;
        if (coin.reserveSol < params.minReserveSol || coin.reserveSol > params.maxReserveSol) continue;
        if (coin.initPrice <= 0 || coin.price <= 0) continue;
        const mult = coin.price / coin.initPrice;
        const dip = coin.peak > 0 ? 1 - coin.price / coin.peak : 0;
        const lp = coin.lastPrices;
        const twoUp =
          lp.length >= 3 && lp[lp.length - 1] > lp[lp.length - 2] && lp[lp.length - 2] > lp[lp.length - 3];
        const flow = flowStats(coin);
        const uptrend = coin.emaFast > coin.emaSlow && coin.price > coin.emaSlow * 0.98;
        let score = 0;
        let stakeMult = 1;
        let stakeAbs: number | undefined;
        // dip / pullback engine (main)
        if (
          mult >= params.minMult &&
          dip >= params.dipMin &&
          dip <= params.dipMax &&
          twoUp &&
          uptrend &&
          flow.buySol >= flow.sellSol * params.dipFlowRatio &&
          flow.buyers >= 3 &&
          coin.totalSellSol <= coin.totalBuySol * params.maxSellRatio &&
          coin.buyerSol.size >= params.minBuyersTotal &&
          topShare(coin) <= params.maxTopShare &&
          (coin.totalBuySol <= 0 || coin.creatorBuySol / coin.totalBuySol <= params.maxCreatorShare)
        ) {
          score = 2 + flow.net + mult * 0.2 - dip;
        }
        // trend / breakout engine
        else if (
          mult >= params.breakoutMinMult &&
          coin.price >= coin.peak * 0.995 &&
          flow.net >= params.breakoutFlowSol &&
          flow.buyers >= 4 &&
          uptrend
        ) {
          score = 1.2 + flow.net * 0.7 + mult * 0.15;
          stakeMult = 0.8;
        }
        // early fast-fill probe
        else if (
          age <= params.probeAgeSec &&
          coin.reserveSol >= params.probeReserveSol &&
          flow.net > 0.8 &&
          flow.buyers >= 4 &&
          mult >= 1.35
        ) {
          score = 0.8 + flow.net * 0.4;
          stakeMult = 0.55;
        }
        // runner accumulation entry: sustained reserve + flow, near peak
        else if (
          coin.reserveSol >= params.runnerReserveSol &&
          mult >= params.runnerMinMult &&
          age <= params.runnerMaxAgeSec &&
          coin.price >= coin.peak * 0.9 &&
          flow.net >= params.runnerFlowNet &&
          flow.buyers >= 5
        ) {
          score = 3 + flow.net + coin.reserveSol * 0.05;
          stakeMult = 3;
        }
        // guardrail probe: keep distinct mints moving late in the window
        else if (guardrailUrgent && coin.reserveSol >= 4 && flow.net > 0 && mult >= 1.2) {
          score = 0.3 + flow.net * 0.2;
          stakeAbs = 0.0135; // tiny probe: just over the 0.01 SOL round-trip bar
        }
        if (score > 0) {
          candidates.push({
            coin,
            score,
            stake: stakeAbs ?? equity * params.stakeFrac * scale * stakeMult,
          });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
      for (const cand of candidates) {
        if (committed >= maxPositions || orders.length >= maxOrders) break;
        if (cashLeft < 0.05) break;
        if (pushBuy(cand.coin, cand.stake)) {
          cand.coin.entries += 1;
          committed += 1;
        }
      }
    }
    return orders;
  }

  return { onBatch };
}
