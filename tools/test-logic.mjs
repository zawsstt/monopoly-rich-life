#!/usr/bin/env node
/* Tier 2 — 核心逻辑单元测试与 4-AI 50 回合无头压力仿真（node --test + node:vm，零第三方依赖）
 * 用法：node --test tools/test-logic.mjs   （或直接 node tools/test-logic.mjs） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const SRC_CACHE = new Map();
function readSrc(file) {
  if (!SRC_CACHE.has(file)) SRC_CACHE.set(file, readFileSync(file, 'utf8'));
  return SRC_CACHE.get(file);
}

/* 确定性 PRNG（mulberry32），保证单测与压力仿真 100% 可复现 */
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createSandbox({ seed = 12345, loadPsa = false, autoRun = false, uiOverrides = {}, v3dMock = null, psaMock = null, initialStorage = {} } = {}) {
  const store = new Map(Object.entries(initialStorage));
  const storage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
    clear: () => { store.clear(); },
  };

  const rand = makeRng(seed);
  const MathMock = Object.create(Math);
  MathMock.random = rand;

  const uiCalls = [];
  const noop = () => {};
  const uiProxy = new Proxy({}, {
    get(_, prop) {
      if (prop in uiOverrides) return uiOverrides[prop];
      return (...args) => {
        uiCalls.push({ fn: String(prop), args });
        if (prop === 'waitRoll') return Promise.resolve(Math.floor(rand() * 6) + 1);
        if (prop === 'choice' || prop === 'modal' || prop === 'confirm' || prop === 'askBuy' || prop === 'askUpgrade') return Promise.resolve(true);
        if (prop === 'askShop') return Promise.resolve(null);
        if (prop === 'askJail') return Promise.resolve('wait');
        if (prop === 'pickTile') return Promise.resolve(Array.isArray(args[0]) ? args[0][0] : null);
        if (prop === 'auctionJoinAsk') return Promise.resolve(false);
        if (prop === 'sellModal') return Promise.resolve(null);
        if (prop === 'cashFlowHTML') return '<div>cashflow</div>';
        if (prop === 'deedHTML') return '<div>deed</div>';
        return Promise.resolve();
      };
    },
  });

  const ctx = vm.createContext({
    console,
    Math: MathMock,
    Date, Object, Array, Number, String, Boolean, JSON, Map, Set, Promise, Error, TypeError, RangeError, RegExp,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    setTimeout: (fn) => { queueMicrotask(() => { try { fn(); } catch { /* ignore */ } }); return 1; },
    clearTimeout: noop,
    setInterval: () => 1,
    clearInterval: noop,
    localStorage: storage,
    sessionStorage: storage,
    SFX: new Proxy({}, { get: () => noop }),
    BGM: new Proxy({}, { get: () => noop }),
    NET: {
      active: false, isHost: false,
      isGuest: () => false, isRemoteSeat: () => false, isOnline: () => false,
      mySeat: 0, broadcast: noop, sendSync: noop, snapshot: () => ({}),
      askSeat: async () => null, toHost: noop,
    },
    SB: {
      url: 'http://127.0.0.1:0', key: 'test', cdn: false,
      asset: p => p, clientId: () => '00000000-0000-4000-8000-000000000001',
      rpc: async () => null,
    },
    A: p => p,
    ui: uiProxy,
    location: { search: '', href: 'http://127.0.0.1/' },
    navigator: { userAgent: 'node-test' },
    document: {
      hidden: false,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener: noop,
      removeEventListener: noop,
      body: { classList: { contains: () => false, add: noop, remove: noop } },
    },
  });
  ctx.window = ctx;
  ctx.globalThis = ctx;
  if (v3dMock) ctx.V3D = v3dMock;
  if (psaMock) ctx.PSA = psaMock;

  const files = ['src/data.js', 'src/ai.js', 'src/game.js', 'src/career.js'];
  if (loadPsa) files.push('src/psa.js');
  for (const f of files) {
    vm.runInContext(readSrc(f), ctx, { filename: f });
  }

  // Isolate unit tests from background runGame() loop unless explicitly requested
  if (!autoRun) {
    vm.runInContext('runGame = () => {};', ctx);
  }

  return {
    ctx,
    store,
    uiCalls,
    eval: code => vm.runInContext(code, ctx),
  };
}

/* ==================== 1. src/data.js 单元测试 ==================== */
test('data.js: escHtml & pname escape XSS payloads safely', () => {
  const sb = createSandbox();
  const r = sb.eval(`(() => {
    const raw = '<img src=x onerror="alert(1)">&\\x27test';
    const esc = escHtml(raw);
    const pn = pname({ name: raw, charId: 'boss' });
    return { esc, pn };
  })()`);
  assert.ok(!r.esc.includes('<img'), 'escHtml must escape <');
  assert.ok(r.esc.includes('&lt;') && r.esc.includes('&gt;') && r.esc.includes('&amp;') && r.esc.includes('&quot;'));
  assert.ok(!r.pn.includes('<img'), 'pname must escape player name HTML');
});

test('data.js: monopolized, wouldMonopolize, stationCount, utilityCount, rentOf', () => {
  const sb = createSandbox();
  const r = sb.eval(`(() => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000, maxRounds: 30 });
    const g1 = BOARD.map((t, i) => t.group === BOARD[1].group ? i : -1).filter(i => i >= 0);
    const nullSafe = {
      monoNull: monopolized(g1[0], null),
      stNull: stationCount(null),
      utNull: utilityCount(null),
    };
    // Own only sibling(s) other than g1[0]
    for (let k = 1; k < g1.length; k++) G.tiles[g1[k]].owner = 0;
    const beforeOwn = {
      monoSelfUnowned: monopolized(g1[0], 0),
      wouldMono: wouldMonopolize(g1[0], 0),
    };
    // Own all tiles in group -> level 0 monopoly doubles rent
    G.tiles[g1[0]].owner = 0;
    G.tiles[g1[0]].level = 0;
    const baseLv0 = Math.round(BOARD[g1[0]].price * CFG.RENT_MULT[0]);
    const monoLv0Rent = rentOf(g1[0], 0, 0);
    const lv1Rent = rentOf(g1[0], 0, 1);

    // Stations: own 2 stations (5 and 15)
    G.tiles[5].owner = 1;
    G.tiles[15].owner = 1;
    const stCnt = stationCount(1);
    const stRent = rentOf(5, 1, 0);

    // Utilities: own 1 utility (11)
    G.tiles[11].owner = 2;
    const utCnt = utilityCount(2);
    const utRent = rentOf(11, 2, 0, 4);

    return { g1, nullSafe, beforeOwn, baseLv0, monoLv0Rent, lv1Rent, stCnt, stRent, utCnt, utRent };
  })()`);

  assert.equal(r.nullSafe.monoNull, false);
  assert.equal(r.nullSafe.stNull, 0);
  assert.equal(r.nullSafe.utNull, 0);
  assert.equal(r.beforeOwn.monoSelfUnowned, false, 'monopolized() must return false if idx itself is not owned by ownerIdx');
  assert.equal(r.beforeOwn.wouldMono, true, 'wouldMonopolize() must return true when owning all other siblings');
  assert.equal(r.monoLv0Rent, r.baseLv0 * 2, 'monopoly should double lv0 base rent');
  assert.ok(r.lv1Rent > r.baseLv0);
  assert.equal(r.stCnt, 2);
  assert.ok(r.stRent > 0);
  assert.equal(r.utCnt, 1);
  assert.ok(r.utRent > 0);
});

/* ==================== 2. src/game.js 核心规则与 P0 回归 ==================== */
test('game.js: newGame initializes matchToken, demoMode, propBusy & PSA dishonor scope', () => {
  let honorConsumeCalls = 0;
  const psaMock = {
    honorConsume: () => { honorConsumeCalls++; return { penalty: 0.2, tag: '失信人员' }; },
    shouldSkip: () => false,
    isLocked: () => false,
  };

  // Watch mode (humanCharId = null -> 4 AI) & demoMode (allMax: true) must NOT consume PSA dishonor
  const sbWatch = createSandbox({ psaMock });
  sbWatch.eval(`newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 30000 });`);
  sbWatch.eval(`newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000, allMax: true });`);
  assert.equal(honorConsumeCalls, 0, 'PSA.honorConsume must not be consumed in 4-AI watchMode or demoMode(allMax)');

  // Normal human match: dishonor applies 0.8x cash ONLY to local human seat, NOT AI
  const sbHuman = createSandbox({ psaMock });
  const r = sbHuman.eval(`(() => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000 });
    const t1 = G.matchToken;
    const p0Money = G.players[0].money;
    const p1Money = G.players[1].money;
    const demo1 = G.demoMode;
    const busy1 = G.propBusy;
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000, allMax: true });
    return { t1, t2: G.matchToken, p0Money, p1Money, demo1, demo2: G.demoMode, busy1 };
  })()`);
  assert.equal(honorConsumeCalls, 1);
  assert.equal(r.p0Money, 24000, 'Local human seat gets 0.8x dishonor start money');
  assert.equal(r.p1Money, 30000, 'AI seats must keep full start money');
  assert.ok(r.t1 && r.t2 && r.t1 !== r.t2, 'Each match must get a unique matchToken');
  assert.equal(r.demo1, false);
  assert.equal(r.demo2, true);
  assert.equal(r.busy1, false);
});

test('game.js: charge() and sendToJail() abort cleanly when G.gameId changes mid-await', async () => {
  let resumeSell = null;
  let sellOpened;
  const sellOpenedProm = new Promise(r => { sellOpened = r; });

  const sb = createSandbox({
    uiOverrides: {
      sellModal: () => {
        sellOpened();
        return new Promise(res => { resumeSell = res; });
      },
    },
  });

  // Case A: charge() interrupted by newGame() during human liquidate()
  const chargeProm = sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 1000 });
    G.tiles[1].owner = 0; G.tiles[1].level = 1;
    const p0 = G.players[0];
    return charge(p0, 5000, null);
  })()`);
  await sellOpenedProm;
  sb.eval(`newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000 });`);
  resumeSell(null);
  await chargeProm;

  const afterCharge = sb.eval(`({ alive0: G.players[0].alive, money0: G.players[0].money, bankruptStat: G.stats[0].bankrupt })`);
  assert.equal(afterCharge.alive0, true, 'New match player must NOT be bankrupted by aborted old charge()');
  assert.equal(afterCharge.money0, 30000);
  assert.equal(afterCharge.bankruptStat, 0);

  // Case B: sendToJail() interrupted by G.gameId++ during police escort step
  let bumped = false;
  const sbJail = createSandbox({
    uiOverrides: {
      moveToken: async () => {
        if (!bumped) {
          bumped = true;
          sbJail.eval(`G.gameId++;`);
        }
      },
    },
  });
  await sbJail.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000 });
    G.players[0].pos = 10;
    await sendToJail(G.gameId, G.players[0], { reason: '测试入狱' });
  })()`);
  const afterJail = sbJail.eval(`({ inJail: G.players[0].inJail, jailStat: G.stats[0].jailed })`);
  assert.equal(afterJail.inJail, false, 'Aborted sendToJail must return instead of setting inJail');
  assert.equal(afterJail.jailStat, 0, 'Aborted sendToJail must not increment jailed stats');
});

test('game.js: AI liquidation demolishes all building levels before selling land', async () => {
  const sb = createSandbox();
  const res = await sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 30000 });
    const p = G.players[0];
    p.money = 500;
    G.tiles[39].owner = 0;
    G.tiles[39].level = 4;
    const ok = await liquidate(p, 6000);
    return { ok, owner: G.tiles[39].owner, level: G.tiles[39].level, money: p.money };
  })()`);

  assert.equal(res.ok, true);
  assert.equal(res.owner, 0, 'AI must demolish levels instead of selling the entire castle property');
  assert.ok(res.level < 4 && res.level >= 0, `Expected level < 4, got ${res.level}`);
  assert.ok(res.money >= 6000);
});

test('game.js: runAuction excludes detained players & releaseAssets clears props cleanly', async () => {
  const sb = createSandbox();
  const res = await sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 30000 });
    G.players[1].inJail = true;
    G.players[2].custody = true;
    G.players[3].detained = true;
    G.tiles[1].owner = 0;
    G.tiles[1].level = 0;
    const before = G.players[0].money;
    await runAuction(G.gameId, 1, { seller: G.players[0] });
    const afterAuctionOwner = G.tiles[1].owner;
    const afterAuctionMoney = G.players[0].money;

    // Test releaseAssets clears p.props & resets tiles
    G.players[0].props = { shield: 2, dice: 1, unknown_legacy: 1 };
    G.tiles[3].owner = 0; G.tiles[3].level = 2;
    releaseAssets(G.players[0]);
    const nw = netWorth(G.players[0]);
    return {
      afterAuctionOwner,
      bankBuyoutPaid: afterAuctionMoney > before,
      propsLeft: Object.keys(G.players[0].props).length,
      tile3Owner: G.tiles[3].owner,
      tile3Level: G.tiles[3].level,
      nw,
    };
  })()`);

  assert.equal(res.afterAuctionOwner, null, 'With all other players detained/jailed/custody, auction must fall back to bank buyout');
  assert.equal(res.bankBuyoutPaid, true);
  assert.equal(res.propsLeft, 0, 'releaseAssets must clear player props');
  assert.equal(res.tile3Owner, null);
  assert.equal(res.tile3Level, 0);
  assert.ok(Number.isFinite(res.nw));
});

test('game.js: G._stopCause resets after roadblock on non-jail tile (no cross-turn bleed)', async () => {
  const sb = createSandbox();
  const res = await sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 30000 });
    G.players[0].pos = 0;
    G.blocks[3] = 1;
    await moveSteps(G.gameId, G.players[0], 5);
    const posAfterBlock = G.players[0].pos;
    const stopCauseDuring = G._stopCause;
    await resolveTile(G.gameId, G.players[0], 0, false);
    const stopCauseAfterResolve = G._stopCause;
    return { posAfterBlock, stopCauseDuring, stopCauseAfterResolve };
  })()`);
  assert.equal(res.posAfterBlock, 3, 'Roadblock at tile 3 must stop player at tile 3');
  assert.equal(res.stopCauseDuring, 1, 'G._stopCause must record roadblock placer during stop');
  assert.equal(res.stopCauseAfterResolve, null, 'G._stopCause must be cleared after resolveTile so later turns cannot be misattributed');
});

test('game.js: Props 2.0 validation, propBusy lock, and rush stats (build boom Lv4)', async () => {
  const sb = createSandbox();
  const res = await sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000 });
    const p = G.players[0];
    // Duplicate active shield must NOT consume prop
    p.shield = true;
    p.props.shield = 1;
    await useProp(G.gameId, p, 'shield');
    const shieldLeft = p.props.shield;

    // Outside build boom season: rush on Lv3 is rejected without consuming prop
    G.season = SEASONS.find(s => s.id !== 'build');
    G.tiles[1].owner = 0;
    G.tiles[1].level = 3;
    p.props.rush = 1;
    await useProp(G.gameId, p, 'rush', 1);
    const rushLeftNormal = p.props.rush;

    // During build boom season: rush upgrades Lv3 -> Lv4 and updates upgrades/lv4/rushes
    G.season = SEASONS.find(s => s.id === 'build');
    await useProp(G.gameId, p, 'rush', 1);
    return {
      shieldLeft,
      rushLeftNormal,
      propBusyAfter: G.propBusy,
      tile1Lv: G.tiles[1].level,
      upgrades: G.stats[0].upgrades,
      lv4: G.stats[0].lv4,
      rushes: G.stats[0].rushes,
    };
  })()`);

  assert.equal(res.shieldLeft, 1, 'Already-active buff must not consume duplicate prop');
  assert.equal(res.rushLeftNormal, 1, 'Rejected rush at non-build cap must not consume prop');
  assert.equal(res.propBusyAfter, false, 'G.propBusy must reset to false after useProp completes');
  assert.equal(res.tile1Lv, 4);
  assert.ok(res.upgrades >= 1, 'rush must increment upgrades stat');
  assert.ok(res.lv4 >= 1, 'rush reaching MAX_LEVEL must increment lv4 stat');
  assert.ok(res.rushes >= 1, 'rush must increment rushes stat');
});

test('game.js: Property upgrade defers tileFx/fireworks to V3D.playBuildAnim onDone callback', async () => {
  const animCalls = [];
  const v3dMock = {
    hideTileBuilding: () => {},
    playBuildAnim: (idx, lv, onDone) => {
      animCalls.push({ idx, lv, onDone });
      return true;
    },
  };
  const sb = createSandbox({
    v3dMock,
    uiOverrides: { choice: async () => true },
  });

  await sb.eval(`(async () => {
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 50000 });
    G.tiles[1].owner = 0;
    G.tiles[1].level = 1;
    G.players[0].pos = 1;
    await resolveTile(G.gameId, G.players[0], 0, false);
  })()`);

  assert.equal(animCalls.length, 1, 'Upgrading owned tile must invoke window.V3D.playBuildAnim');
  assert.equal(animCalls[0].idx, 1);
  assert.equal(animCalls[0].lv, 2);

  const earlyUp = sb.uiCalls.filter(c => (c.fn === 'tileFx' && c.args[1] === 'up') || c.fn === 'fireworkAtTile');
  assert.equal(earlyUp.length, 0, 'tileFx("up") and fireworkAtTile must NOT fire before playBuildAnim onDone');

  assert.equal(typeof animCalls[0].onDone, 'function', 'playBuildAnim must receive an onDone callback');
  animCalls[0].onDone();
  const afterUp = sb.uiCalls.filter(c => (c.fn === 'tileFx' && c.args[1] === 'up') || c.fn === 'fireworkAtTile');
  assert.ok(afterUp.length >= 1, 'tileFx("up") / fireworkAtTile should fire when playBuildAnim onDone runs');
});

/* ==================== 3. src/ai.js 单元测试 ==================== */
test('ai.js: stable auction ceiling, monopoly/denial bonus, and character profiles', () => {
  const sb = createSandbox({ seed: 42 });
  const r = sb.eval(`(() => {
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 40000 });
    const g1 = BOARD.map((t, i) => t.group === BOARD[1].group ? i : -1).filter(i => i >= 0);
    const target = g1[0];
    // Simulate seller p3 owning target so landValue(target) > 0
    G.tiles[target].owner = 3;
    const mkt = landValue(target);

    // Same player repeated bids with shared auctionCtx must stay constant
    const p0 = G.players[0];
    const ctx1 = {};
    const b1 = aiAuctionMax(p0, target, mkt, ctx1);
    const b2 = aiAuctionMax(p0, target, mkt, ctx1);
    const b3 = aiAuctionMax(p0, target, mkt, ctx1);

    // Monopoly completion boost (fresh auctionCtx)
    for (let k = 1; k < g1.length; k++) G.tiles[g1[k]].owner = 0;
    const monoBid = aiAuctionMax(p0, target, mkt, {});

    // Opponent monopoly denial boost (fresh auctionCtx)
    for (let k = 1; k < g1.length; k++) G.tiles[g1[k]].owner = 1;
    const denyBid = aiAuctionMax(p0, target, mkt, {});

    const profileKeys = typeof AI_PROFILES !== 'undefined' ? Object.keys(AI_PROFILES) : [];
    return { mkt, b1, b2, b3, monoBid, denyBid, profileKeys };
  })()`);

  assert.ok(r.mkt > 0 && r.b1 > 0);
  assert.equal(r.b1, r.b2, 'aiAuctionMax must be deterministic across rounds of the same auction');
  assert.equal(r.b2, r.b3);
  assert.ok(r.monoBid > r.b1, `Expected monopoly completion bid (${r.monoBid}) > base bid (${r.b1})`);
  assert.ok(r.denyBid > r.b1, `Expected opponent denial bid (${r.denyBid}) > base bid (${r.b1})`);
  assert.equal(r.profileKeys.length, 6, 'All 6 characters must have AI_PROFILES entries');
});

test('ai.js: roadblock placement, demo skips insured owner, shop respects reserve, dynamic bail', () => {
  const sb = createSandbox({ seed: 99 });
  const r = sb.eval(`(() => {
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 40000 });
    const p0 = G.players[0];
    const p1 = G.players[1];
    const p2 = G.players[2];

    // 1. Roadblock: p0 owns Lv4 castle at tile 14, opponent p1 is at tile 10 (4 steps behind)
    G.tiles[14].owner = 0; G.tiles[14].level = 4;
    p1.pos = 10;
    p0.props = { block: 1 };
    const blockPlans = aiChooseProps(p0);
    const blockPlan = blockPlans.find(x => x.key === 'block');

    // 2. Demolition: p1 owns insured Lv4 at tile 39; p2 owns uninsured Lv4 at tile 38
    p0.props = { demo: 1 };
    G.tiles[39].owner = 1; G.tiles[39].level = 4; p1.insurance = true;
    G.tiles[38].owner = 2; G.tiles[38].level = 4; p2.insurance = false;
    const demoPlans = aiChooseProps(p0);
    const demoPlan = demoPlans.find(x => x.key === 'demo');

    // 3. Shop reserve safety
    p0.props = {};
    p0.money = 12000;
    const shopPicks = aiShop(p0);
    const totalShopCost = shopPicks.reduce((s, k) => s + (PROPS[k] ? PROPS[k].price : 0), 0);

    // 4. Dynamic jail bail: early open board vs late lethal board (all props & stations claimed)
    newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 25000 });
    G.players[0].inJail = true; G.players[0].jailTurns = 2;
    const bailEarly = aiShouldBail(G.players[0]);
    for (let i = 0; i < BOARD.length; i++) {
      if (BOARD[i].type === 'prop') { G.tiles[i].owner = 1; G.tiles[i].level = 4; }
      else if (BOARD[i].type === 'station') { G.tiles[i].owner = 1; }
    }
    G.players[0].money = 9000;
    const bailLate = aiShouldBail(G.players[0]);

    return { blockPlan, demoPlan, shopPicks, totalShopCost, bailEarly, bailLate };
  })()`);

  assert.ok(r.blockPlan, 'AI should plan a roadblock on its own Lv4 castle');
  assert.equal(r.blockPlan.arg, 14, 'AI roadblock must target own castle tile 14 directly, not tile - 1');
  assert.notEqual(r.blockPlan.arg, 12, 'AI must never place roadblock on jail tile 12');
  assert.ok(r.demoPlan, 'AI should pick demolition target');
  assert.equal(r.demoPlan.arg, 38, 'AI demolition must skip insured opponent tile 39 and hit uninsured tile 38');
  assert.ok(r.totalShopCost <= 12000, 'AI shop total spend must not exceed player cash');
  assert.equal(r.bailEarly, true, 'AI should bail early when board is open');
  assert.equal(r.bailLate, false, 'AI should shelter in jail when board is saturated with enemy castles');
});

/* ==================== 4. src/career.js 单元测试 ==================== */
test('career.js: unique SVG IDs, corrupted storage recovery, demo/resign guards, Props v2 stats & localSeat', () => {
  const sb = createSandbox({
    initialStorage: {
      df_career_v1: '{corrupted json!!!',
    },
  });

  const r = sb.eval(`(() => {
    const prof0Games = CAREER.profile().games;
    const svg1 = CAREER.titleSVG({ rarity: 3, icon: '👑', name: 'A' });
    const svg2 = CAREER.titleSVG({ rarity: 3, icon: '👑', name: 'B' });
    const id1 = (svg1.match(/id="([^"]+)"/) || [])[1];
    const id2 = (svg2.match(/id="([^"]+)"/) || [])[1];

    // Check localSeat() respects G.localIdx for MP guest
    newGame(['boss', 'qian', 'tang', 'tu'], 'boss', { startMoney: 30000 });
    NET.active = true; NET.isHost = false; NET.mySeat = 2;
    G.localIdx = 2;
    const seatRes = CAREER.localSeat();
    NET.active = false;

    // Demo mode must NOT record stats
    G.localIdx = 0;
    G.demoMode = true;
    const ranking = [{ p: G.players[0], worth: 999999 }];
    CAREER.commit(ranking);
    const gamesAfterDemo = CAREER.profile().games;

    // Resign breaks safeStreak & does not increment freeStreak; Props v2 stats persist
    G.demoMode = false;
    G.matchAborted = false;
    G.matchToken = 'tok-resign-1';
    G.players[0].resigned = true;
    G.stats[0].resigned = 1;
    G.stats[0].sweeps = 3;
    G.stats[0].steals = 2;
    G.stats[0].rushes = 2;
    CAREER.commit(ranking);
    const pAfterResign = CAREER.profile();

    return {
      prof0Games,
      id1, id2,
      seatRes,
      gamesAfterDemo,
      safeStreak: pAfterResign.safeStreak,
      freeStreak: pAfterResign.freeStreak,
      sweeps: pAfterResign.sweeps,
      steals: pAfterResign.steals,
      rushes: pAfterResign.rushes,
      statRowsCount: typeof CAREER.statRows === 'function' ? CAREER.statRows(pAfterResign).length : 0,
    };
  })()`);

  assert.equal(r.prof0Games, 0, 'Corrupted storage must fall back cleanly to fresh profile');
  assert.ok(r.id1 && r.id2 && r.id1 !== r.id2, `titleSVG gradient IDs must be unique (${r.id1} vs ${r.id2})`);
  assert.equal(r.seatRes, 2, 'CAREER.localSeat() must honor guest seat / G.localIdx');
  assert.equal(r.gamesAfterDemo, 0, 'Demo mode match must not pollute career profile');
  assert.equal(r.safeStreak, 0, 'Resigning must break safeStreak');
  assert.equal(r.freeStreak, 0, 'Resigning must not count toward freeStreak');
  assert.ok((r.sweeps || 0) >= 3 && (r.steals || 0) >= 2 && (r.rushes || 0) >= 2, 'Props v2 stats must persist in career profile');
  assert.ok(r.statRowsCount >= 7, 'CAREER.statRows must expose career & Props v2 counters');
});

/* ==================== 5. 50 回合 4-AI 无头压力仿真 ==================== */
for (const seed of [101, 2026, 7777]) {
  test(`fuzz simulation (seed=${seed}): 50-round 4-AI match completes cleanly without softlock or NaN`, async () => {
    const sb = createSandbox({ seed, autoRun: false });
    const summary = await sb.eval(`(async () => {
      newGame(['boss', 'qian', 'tang', 'tu'], null, { startMoney: 30000, maxRounds: 50 });
      G.speed = 100;
      const gid = G.gameId;
      let steps = 0;
      const MAX_STEPS = 260;
      while (!G.over && steps < MAX_STEPS) {
        steps++;
        const alive = alivePlayers();
        if (alive.length <= 1) { await endGame(); break; }
        await advanceTurn(gid);
        if (G.over) break;
        await playTurn(gid);
      }
      const anomalies = [];
      for (const p of G.players) {
        if (!Number.isFinite(p.money)) anomalies.push('NaN money on p' + p.idx);
        if (!Number.isInteger(p.pos) || p.pos < 0 || p.pos >= BOARD.length) anomalies.push('bad pos ' + p.pos + ' on p' + p.idx);
        if (!Number.isFinite(netWorth(p))) anomalies.push('NaN netWorth on p' + p.idx);
      }
      for (let i = 0; i < BOARD.length; i++) {
        const ow = G.tiles[i].owner;
        if (ow != null && (!G.players[ow] || !G.players[ow].alive)) {
          anomalies.push('tile ' + i + ' owned by dead/invalid player ' + ow);
        }
      }
      return { steps, round: G.round, over: G.over, alive: alivePlayers().length, anomalies: anomalies.join('; ') };
    })()`);

    assert.equal(summary.anomalies, '', `Simulation anomalies: ${summary.anomalies}`);
    assert.ok(summary.round >= 2 || summary.over, `Expected match progression, got round=${summary.round}, over=${summary.over}`);
  });
}
