/* ============================================================
 * AI 决策：购买 / 升级 / 拍卖 / 监狱保释 / 道具 / 商店 / 角色性格
 * ============================================================ */
'use strict';

const AI_RESERVE = 4500;   // 默认现金安全垫

/* 六位角色性格参数（对应 data.js CHARACTERS 设定）：
 *  reserve    基础现金安全垫
 *  buyAggro   买地激进度（>1 更敢抢地、允许更薄安全垫）
 *  upAggro    升级激进度（>1 更爱冲高楼与城堡）
 *  aucMult    拍卖心理价倍率
 *  bailDanger 监狱避险敏感度（>1 后期更懂得蹲狱避开敌方城堡）
 *  propBias   商店选买道具的性格权重 */
const AI_PROFILES = {
  boss:   { reserve: 3500, buyAggro: 1.25, upAggro: 1.25, aucMult: 1.12, bailDanger: 0.75, propBias: { rush: 1.5, bailiff: 1.4, demo: 1.1, insurance: 1.2 } },
  qian:   { reserve: 6000, buyAggro: 0.95, upAggro: 1.05, aucMult: 1.00, bailDanger: 1.25, propBias: { insurance: 1.5, piggy: 1.5, bailiff: 1.4, shield: 1.3, sweeper: 1.3 } },
  tang:   { reserve: 4000, buyAggro: 1.05, upAggro: 0.95, aucMult: 0.98, bailDanger: 0.90, propBias: { dice: 1.6, shield: 1.4, equal: 1.4, rush: 1.1 } },
  tu:     { reserve: 2600, buyAggro: 1.40, upAggro: 0.90, aucMult: 1.18, bailDanger: 0.80, propBias: { block: 1.4, sweeper: 1.2, insurance: 1.2, thief: 0.5, frame: 0.5 } },
  ren:    { reserve: 4200, buyAggro: 0.95, upAggro: 1.00, aucMult: 0.95, bailDanger: 1.00, propBias: { demo: 1.6, frame: 1.6, thief: 1.5, block: 1.5, sweeper: 1.1 } },
  doudou: { reserve: 5000, buyAggro: 1.05, upAggro: 1.15, aucMult: 1.05, bailDanger: 1.15, propBias: { dice: 1.5, shield: 1.4, insurance: 1.4, rush: 1.3, sweeper: 1.3, bailiff: 1.2 } },
};
function aiProfile(p) { return (p && AI_PROFILES[p.charId]) || AI_PROFILES.doudou; }

/* ---------- 共用探针与棋盘局面评估 ---------- */
function aiOpponents(p) { return alivePlayers().filter(q => q !== p); }
function aiOppHolds(p, k) { return aiOpponents(p).some(q => (q.props[k] || 0) > 0); }
function aiInvCount(q) { let n = 0; for (const k in q.props) n += (q.props[k] | 0); return n; }
/* 库存价值（可选排除某 key，如窃贼卡偷不到窃贼卡） */
function aiInvValue(q, skipKey) {
  let v = 0;
  for (const k in q.props) { if (k === skipKey || !PROPS[k]) continue; v += (q.props[k] | 0) * PROPS[k].price; }
  return v;
}
function aiHasLv(p, lv) { return BOARD.some((t, i) => t.type === 'prop' && G.tiles[i].owner === p.idx && G.tiles[i].level >= lv); }
function aiRushCap() { return (G.season && G.season.id === 'build') ? 4 : 3; }
function aiAhead(from, to) { return (to - from + BOARD.length) % BOARD.length; }
function aiOwnerHeld(owner) {
  return !owner || owner.inJail || owner.detained || owner.custody || !!(window.PSA && PSA.shouldSkip && PSA.shouldSkip(owner.idx));
}
/* 踩中 idx 实际须付给对手的租金（考虑季节加成、在押免租、公用事业估算均值 3.5→4 点） */
function aiTileRent(idx, payer, stepRoll) {
  const t = BOARD[idx], st = G.tiles[idx];
  if (!t || !st || st.owner == null || st.owner === payer.idx) return 0;
  if (t.type !== 'prop' && t.type !== 'station' && t.type !== 'utility') return 0;
  const owner = G.players[st.owner];
  if (!owner || !owner.alive || aiOwnerHeld(owner)) return 0;
  return seasonRent(rentOf(idx, st.owner, st.level || 0, t.type === 'utility' ? (stepRoll || 4) : undefined));
}
/* 检查 idx 若被某对手买下是否会令该对手形成同色垄断 */
function aiOppWouldMonopolize(p, idx) {
  const t = BOARD[idx];
  if (!t || !t.group) return false;
  return aiOpponents(p).some(q => wouldMonopolize(idx, q.idx));
}
/* 前方 1..maxStep 内第一个生效路障的步数（0 = 无路障；可排除即将被清障车拆掉的格） */
function aiNextBlockStep(pos, maxStep, ignorePos) {
  for (let s = 1; s <= maxStep; s++) {
    const i2 = (pos + s) % BOARD.length;
    if (i2 !== 0 && i2 !== ignorePos && G.blocks[i2] != null) return s;
  }
  return 0;
}

/* ---------- 购地 / 升级 / 监狱保释 / 拍卖 ---------- */
function aiWantBuy(p, idx) {
  const t = BOARD[idx];
  if (!t || p.money < t.price) return false;
  const prof = aiProfile(p);
  const rest = p.money - t.price;
  const completesMono = wouldMonopolize(idx, p.idx);
  const blocksOpp = aiOppWouldMonopolize(p, idx);
  let sameGroup = 0;
  if (t.group) BOARD.forEach((x, i) => { if (x.group === t.group && G.tiles[i].owner === p.idx) sameGroup++; });
  const baseReserve = Math.round(prof.reserve / prof.buyAggro);
  let reserve = baseReserve;
  if (completesMono) reserve = Math.min(1500, Math.round(baseReserve * 0.45));
  else if (blocksOpp) reserve = Math.min(2400, Math.round(baseReserve * 0.65));
  else if (sameGroup > 0 || (t.type === 'station' && stationCount(p.idx) >= 1) || (t.type === 'utility' && utilityCount(p.idx) >= 1)) {
    reserve = Math.round(baseReserve * 0.72);
  }
  if (rest < reserve) return false;
  // 高价地：非凑垄断/非封锁且性格保守时留足余粮
  if (t.price >= 11000 && !completesMono && !blocksOpp && sameGroup === 0) {
    const cushion = t.price * (0.35 / prof.buyAggro);
    if (rest < cushion) return false;
  }
  return true;
}

function aiWantUpgrade(p, idx) {
  const t = BOARD[idx], st = G.tiles[idx];
  if (!t || !st || st.level >= CFG.MAX_LEVEL) return false;
  const cost = seasonCost(t.buildCost);
  if (p.money < cost) return false;
  const prof = aiProfile(p);
  const rest = p.money - cost;
  const mono = monopolized(idx, p.idx);
  const buildSeason = !!(G.season && G.season.id === 'build');
  const seasonFactor = buildSeason ? 0.7 : 1;
  // 1-3 级：按性格安全垫与建设周红利决定是否开工
  if (st.level < 3) {
    const floor = Math.max(900, Math.round(1400 * seasonFactor / prof.upAggro));
    return rest >= floor;
  }
  // 冲 4 级城堡：垄断地段放心冲，非垄断稍留家底兜底
  const ratio = (mono ? 0.30 : 0.52) * seasonFactor / prof.upAggro;
  return rest >= cost * ratio;
}

/* 动态保释决策：前期积极出狱圈地；后期敌方高楼林立时留在狱中可白嫖免租避险 */
function aiShouldBail(p) {
  if (!p || p.money < CFG.JAIL_BAIL + 1500) return false;
  const prof = aiProfile(p);
  let unowned = 0, lethalTiles = 0;
  BOARD.forEach((t, i) => {
    if ((t.type === 'prop' || t.type === 'station' || t.type === 'utility') && G.tiles[i].owner == null) unowned++;
    const r = aiTileRent(i, p);
    if (r >= Math.max(9000, p.money * 0.4)) lethalTiles++;
  });
  let aheadRent = 0;
  for (let s = 1; s <= 12; s++) aheadRent += aiTileRent((p.pos + s) % BOARD.length, p);
  const aheadAvg = aheadRent / 12;
  // 回合上限最后 4 回合且净资产落后：必须出狱搏命
  const urgentRace = G.maxRounds > 0 && (G.maxRounds - G.round) <= 4 && aliveByWorth()[0] !== p;
  if (urgentRace) return p.money >= CFG.JAIL_BAIL + 2000;
  // 前期空地多：趁早出狱抢地
  if (unowned >= 8) return p.money >= Math.max(CFG.JAIL_BAIL + 2000, prof.reserve * 0.9);
  // 后期高危雷区：宁可蹲狱避险（除非自己手握大额现金准备冲城堡）
  if (unowned <= 3 && (lethalTiles >= 4 || aheadAvg * prof.bailDanger > CFG.SALARY * 0.5)) {
    return p.money > 35000 && prof.bailDanger < 0.9;
  }
  return p.money >= Math.max(6000, prof.reserve + CFG.JAIL_BAIL);
}
function aiShouldUseBailCard(p) {
  // 只有在愿意出狱、或前期抢地阶段才交出狱许可证，不在后期城堡雷区里自投罗网
  if (aiShouldBail(p)) return true;
  let unowned = 0;
  BOARD.forEach((t, i) => { if ((t.type === 'prop' || t.type === 'station') && G.tiles[i].owner == null) unowned++; });
  return unowned >= 6;
}

/* 拍卖心理价位：单场拍卖内估值恒定（不每轮重掷随机数）；支持凑垄断与阻断对手垄断加成 */
function aiAuctionMax(p, idx, market, auctionCtx) {
  if (auctionCtx && auctionCtx._aiMax && auctionCtx._aiMax[p.idx] != null) {
    return auctionCtx._aiMax[p.idx];
  }
  const t = BOARD[idx];
  const prof = aiProfile(p);
  let v = market * (0.74 + Math.random() * 0.16) * prof.aucMult;
  const completesMono = wouldMonopolize(idx, p.idx);
  const blocksOpp = aiOppWouldMonopolize(p, idx);
  if (t.group) {
    let same = 0;
    BOARD.forEach((x, i) => { if (x.group === t.group && G.tiles[i].owner === p.idx) same++; });
    if (completesMono) v *= 1.38;       // 直接凑齐垄断，志在必得
    else if (blocksOpp) v *= 1.25;      // 阻断对手垄断，积极抬价抢下
    else if (same > 0) v *= 1.18;       // 已有同色地，适度加价
  } else if (t.type === 'station') {
    const sc = stationCount(p.idx);
    if (sc > 0) v *= 1 + sc * 0.12;
  }
  const minReserve = (completesMono || blocksOpp) ? 1200 : Math.max(1500, Math.round(prof.reserve * 0.5));
  const cap = Math.min(Math.round(v), Math.max(0, p.money - minReserve));
  if (auctionCtx) {
    if (!auctionCtx._aiMax) auctionCtx._aiMax = {};
    auctionCtx._aiMax[p.idx] = cap;
  }
  return cap;
}

/* ---------- 商店购买（道具体系 2.0 + 性格权重 + 累扣已花金额防透支） ---------- */
function aiShop(p) {
  const picks = [];
  const alive = alivePlayers();
  const prof = aiProfile(p);
  const avgCash = alive.reduce((s, q) => s + q.money, 0) / Math.max(1, alive.length);
  const build = !!(G.season && G.season.id === 'build');
  const myLv3 = aiHasLv(p, 3);
  /* 通用瘦身规则（反窃贼韧性）：库存 ≥4 件且无任何激活态 → 先用掉再买 */
  if (aiInvCount(p) >= 4 && !p.shield && !p.insurance && !p.bailiff && !p.piggy) return picks;

  const cands = [];
  const addCand = (k, basePri) => {
    const bias = (prof.propBias && prof.propBias[k] != null) ? prof.propBias[k] : 1;
    if (bias < 0.6 && basePri < 90) return;
    cands.push({ k, score: basePri * bias });
  };

  if (aiOppHolds(p, 'demo') && myLv3 && !p.insurance && !(p.props.insurance > 0)) addCand('insurance', 100);
  addCand('dice', 85);
  addCand('shield', 78);
  addCand('block', 68);
  addCand('sweeper', Object.keys(G.blocks).length > 0 ? 74 : 52);
  addCand('demo', 66);
  if (aiOppHolds(p, 'shield') && myLv3) addCand('bailiff', 72);
  {
    let maxCost = 0, canRush = false;
    const cap = aiRushCap();
    BOARD.forEach((t, i) => {
      if (t.type !== 'prop' || G.tiles[i].owner !== p.idx) return;
      if ((G.tiles[i].level || 0) < cap) canRush = true;
      maxCost = Math.max(maxCost, seasonCost(t.buildCost));
    });
    if (canRush && (build || p.money > PROPS.rush.price + 2 * maxCost)) addCand('rush', build ? 88 : 64);
  }
  if (p.money <= avgCash * 0.6 && alive.length >= 3) addCand('equal', 82);
  if (alive.length >= 3 && p.money > avgCash * 1.6 && !(p.props.equal > 0) && !p.piggy) addCand('piggy', 76);
  {
    const vals = alive.map(q => aiInvValue(q)).sort((a, b) => a - b);
    const m = vals.length >> 1;
    const med = vals.length ? (vals.length % 2 ? vals[m] : (vals[m - 1] + vals[m]) / 2) : 0;
    if (med > 6000) addCand('thief', 62);
  }
  if (alive.length >= 3 && aiOpponents(p).some(q => netWorth(q) > netWorth(p) * 1.15)) addCand('frame', 65);

  cands.sort((a, b) => b.score - a.score);
  const reserveOf = k => k === 'dice' ? 1200 : (k === 'equal' ? 2000 : (k === 'sweeper' ? prof.reserve + 800 : prof.reserve + 1800));
  let cashLeft = p.money;
  const seen = new Set();
  for (const { k } of cands) {
    if (seen.has(k)) continue;
    seen.add(k);
    const P = PROPS[k];
    if (!P || (p.props[k] || 0) >= PROP_MAX) continue;
    if (cashLeft - P.price < reserveOf(k)) continue;
    if (k === 'equal' && cashLeft > avgCash * 0.6) continue;
    picks.push(k);
    cashLeft -= P.price;   // 累扣已选金额，避免第二件打破安全垫或现金不足
    if (picks.length >= 2) break;
  }
  return picks;
}

/* ---------- 掷骰前道具协同决策 ---------- */
function aiChooseProps(p) {
  const acts = [];
  const use = (k, arg) => { if ((p.props[k] || 0) > 0) acts.push({ key: k, arg }); };
  const opps = aiOpponents(p);
  const prof = aiProfile(p);

  // 1) 清障车：优先拆掉前方 1..6 格会把我们逼停在高危格（敌方高租地/拘留所/税格）上的对手路障；
  //    或回收自己放错位置（不在自家高租地也不在拘留所）的路障
  let sweptPos = -1;
  if ((p.props.sweeper || 0) > 0) {
    let target = null, bestPri = 0;
    for (const k in G.blocks) {
      const pos = +k, by = G.blocks[k];
      if (by === p.idx) {
        const isGoodTrap = (BOARD[pos].type === 'prop' && G.tiles[pos].owner === p.idx && G.tiles[pos].level >= 2) || BOARD[pos].type === 'gotojail';
        if (!isGoodTrap && bestPri < 1) { target = pos; bestPri = 1; }
      } else {
        const d = aiAhead(p.pos, pos);
        if (d < 1 || d > 6) continue;
        const trapRent = aiTileRent(pos, p, d);
        const danger = trapRent >= 4000 || BOARD[pos].type === 'gotojail' || BOARD[pos].type === 'tax';
        const pri = danger ? (10 + trapRent / 1000) : 0;
        if (pri > bestPri) { bestPri = pri; target = pos; }
      }
    }
    if (target != null) { use('sweeper', target); sweptPos = target; }
  }

  // 2) 遥控骰子：综合评估 1..6 每步实际落点（考虑路障拦截、升级支付能力、垄断/奖池/幸运格、以及躲避致命高租/拘留所）
  let lockedTile = -1;
  if ((p.props.dice || 0) > 0 && p.forcedDice == null) {
    const blkStep = aiNextBlockStep(p.pos, 6, sweptPos);
    const stepScores = [];
    let bestS = -1, bestScore = -Infinity, bestLand = -1;
    for (let s = 1; s <= 6; s++) {
      const effS = (blkStep > 0 && s >= blkStep) ? blkStep : s;
      const i2 = (p.pos + effS) % BOARD.length;
      const t2 = BOARD[i2], st2 = G.tiles[i2];
      let sc = 0;
      // 经过起点工资
      if (p.pos + effS >= BOARD.length) sc += seasonSalary() * 0.5;
      // 幸运格 / 公园奖池
      if (i2 === G.luckyTile) sc += CFG.LUCKY_REWARD * 0.95;
      if (t2.type === 'park' && G.pot > 0) sc += G.pot * 0.95;
      // 买地价值
      if (st2.owner == null && (t2.type === 'prop' || t2.type === 'station' || t2.type === 'utility')) {
        if (aiWantBuy(p, i2)) {
          sc += 3500 + t2.price * 0.25 * prof.buyAggro;
          if (wouldMonopolize(i2, p.idx)) sc += 7500;
          else if (aiOppWouldMonopolize(p, i2)) sc += 5500;
        }
      }
      // 升级价值（必须真正买得起升级费！）
      if (st2.owner === p.idx && t2.type === 'prop' && st2.level < CFG.MAX_LEVEL) {
        const upCost = seasonCost(t2.buildCost);
        if (p.money >= upCost + 1200 && aiWantUpgrade(p, i2)) {
          sc += 3200 + st2.level * 1800 + (monopolized(i2, p.idx) ? 2000 : 0);
        }
      }
      // 危险扣分（对手高租地、拘留所、税格）
      const rent = aiTileRent(i2, p, effS);
      if (rent > 0) sc -= rent * 1.15;
      if (t2.type === 'gotojail') sc -= 5500;
      if (t2.type === 'tax') sc -= Math.min(4500, Math.round(p.money * 0.1));
      stepScores.push(sc);
      if (sc > bestScore) { bestScore = sc; bestS = s; bestLand = i2; }
    }
    const avgScore = stepScores.reduce((a, b) => a + b, 0) / stepScores.length;
    const minScore = Math.min(...stepScores);
    // 进攻收益显著（凑垄断/抢奖池/高值买升）或防守价值显著（躲避高危雷区）才发动遥控骰子
    if (bestS >= 1 && (bestScore >= 5200 || (minScore <= -6500 && bestScore - avgScore >= 3500))) {
      use('dice', bestS);
      lockedTile = bestLand;
    }
  }

  // 3) 护身符：若遥控骰子已锁定安全格则不浪费；否则按实际应付租金（含 Lv2 垦丁、4 车站、收租季）判定高危
  if ((p.props.shield || 0) > 0 && !p.shield) {
    const dangerThresh = Math.max(7000, p.money * 0.3);
    if (lockedTile >= 0) {
      if (aiTileRent(lockedTile, p) >= dangerThresh) use('shield');
    } else {
      const blkStep = aiNextBlockStep(p.pos, 6, sweptPos);
      const maxS = blkStep > 0 ? blkStep : 6;
      for (let s = 1; s <= maxS; s++) {
        const i2 = (p.pos + s) % BOARD.length;
        if (aiTileRent(i2, p, s) >= dangerThresh) { use('shield'); break; }
      }
    }
  }

  // 4) 保险单：自己存在 lv3+ 建筑且无保险激活、且场上任一对手库存有拆迁令 → 激活
  if ((p.props.insurance || 0) > 0 && !p.insurance && aiHasLv(p, 3) && aiOppHolds(p, 'demo')) use('insurance');

  // 5) 强制收租令：对手持护身符（已激活或在库）且前方 1..10 格内有自己高租金地块 → 激活
  if ((p.props.bailiff || 0) > 0 && !p.bailiff) {
    outer: for (const q of opps) {
      if (!q.shield && !(q.props.shield > 0)) continue;
      for (let s = 1; s <= 10; s++) {
        const i2 = (q.pos + s) % BOARD.length;
        if (G.tiles[i2].owner === p.idx && seasonRent(rentOf(i2, p.idx, G.tiles[i2].level || 0, 4)) >= 7000) {
          use('bailiff'); break outer;
        }
      }
    }
  }

  // 6) 私房钱：自己现金 > 存活者均值 ×1.6、存活 ≥3 人、且有对手持有均富卡 → 激活
  if ((p.props.piggy || 0) > 0 && !p.piggy) {
    const alive = alivePlayers();
    const avg = alive.reduce((s, q) => s + q.money, 0) / Math.max(1, alive.length);
    if (alive.length >= 3 && p.money > avg * 1.6 && aiOppHolds(p, 'equal')) use('piggy');
  }

  // 7) 拆迁令：跳过公开已投保的对手建筑，优先拆除削减租金最大（高价高楼/就在前方）的威胁建筑
  if ((p.props.demo || 0) > 0) {
    let best = null, bestVal = 0;
    const leader = aliveByWorth()[0];
    BOARD.forEach((t, i) => {
      if (t.type !== 'prop') return;
      const st = G.tiles[i];
      if (st.owner == null || st.owner === p.idx || st.level < 3) return;
      const owner = G.players[st.owner];
      if (!owner || !owner.alive) return;
      if (owner.insurance) return;   // 保险单是公开状态，避免白白撞盾
      const drop = rentOf(i, st.owner, st.level) - rentOf(i, st.owner, st.level - 1);
      let val = drop;
      const d = aiAhead(p.pos, i);
      if (d >= 1 && d <= 6) val *= 1.45;          // 就在自己眼前，优先拆！
      if (leader && owner === leader) val *= 1.2; // 重点打击领跑者
      if (val > bestVal) { bestVal = val; best = i; }
    });
    if (best != null) use('demo', best);
  }

  // 8) 加急施工令：优先租金增幅最大 + 垄断组 + 对手 1..6 格内必经之路
  if ((p.props.rush || 0) > 0) {
    const cap = aiRushCap();
    let best = null, bestKey = -1;
    BOARD.forEach((t, i) => {
      if (t.type !== 'prop' || G.tiles[i].owner !== p.idx) return;
      const lv = G.tiles[i].level || 0;
      if (lv >= cap) return;
      const gain = rentOf(i, p.idx, lv + 1) - rentOf(i, p.idx, lv);
      let score = gain + lv * 1500;
      if (monopolized(i, p.idx)) score += 3500;
      if (opps.some(q => { const d = aiAhead(q.pos, i); return d >= 1 && d <= 6; })) score += 4000;
      if (score > bestKey) { bestKey = score; best = i; }
    });
    if (best != null) use('rush', best);
  }

  // 9) 窃贼卡：目标 = 可偷库存价值最高的对手且总值 ≥ 7,500
  if ((p.props.thief || 0) > 0) {
    let best = null, bestV = 0;
    opps.forEach(q => { const v = aiInvValue(q, 'thief'); if (v > bestV) { bestV = v; best = q; } });
    if (best && bestV >= 7500) use('thief', best.idx);
  }

  // 10) 诬陷卡：押送净资产领先自己 ≥15% 的最强对手（同源过滤在押/拘留/净化；接近 PSA 阈值时更谨慎）
  const frameable = q => !q.inJail && !q.detained && !q.custody && !(window.PSA && PSA.shouldSkip && PSA.shouldSkip(q.idx));
  if ((p.props.frame || 0) > 0) {
    const mine = netWorth(p);
    const myCaused = (G.stats && G.stats[p.idx]) ? (G.stats[p.idx].jailCaused | 0) : 0;
    const ratioNeed = myCaused >= 2 ? 1.45 : (p.charId === 'ren' ? 1.05 : 1.15);
    let best = null, bestW = -Infinity;
    opps.forEach(q => { if (!frameable(q)) return; const w = netWorth(q); if (w > bestW) { bestW = w; best = q; } });
    if (best && bestW > mine * ratioNeed) use('frame', best.idx);
  }

  // 11) 路障：直接放在自家高租金地块【本格】（逼停对手必缴重租），严禁放起点/监狱/有人站立格
  if ((p.props.block || 0) > 0 && Object.keys(G.blocks).length < 3) {
    let spot = null, bestScore = 0;
    const canPlace = i => G.blocks[i] == null && BOARD[i].type !== 'start' && BOARD[i].type !== 'jail'
      && !G.players.some(q => q.alive && q.pos === i);
    BOARD.forEach((t, i) => {
      if (!canPlace(i)) return;
      if (t.type === 'prop' && G.tiles[i].owner === p.idx) {
        const lv = G.tiles[i].level || 0;
        const rent = seasonRent(rentOf(i, p.idx, lv));
        if (lv < 2 && rent < 6000) return;
        const approaching = opps.filter(q => { const d = aiAhead(q.pos, i); return d >= 1 && d <= 6 && !q.inJail && !q.detained; }).length;
        const sc = rent * (approaching > 0 ? (1.5 + approaching * 0.5) : 0.6);
        if (sc > bestScore) { bestScore = sc; spot = i; }
      }
    });
    // 丧彪额外战术：有对手在拘留所前 1..6 格且自己尚未临近 PSA 阈值时，直接封堵 32 号格
    if (spot == null && p.charId === 'ren' && canPlace(32) && (!G.stats || (G.stats[p.idx].jailCaused | 0) < 2)) {
      if (opps.some(q => { const d = aiAhead(q.pos, 32); return d >= 1 && d <= 6 && !q.inJail && !q.detained; })) spot = 32;
    }
    if (spot != null) use('block', spot);
  }

  // 12) 均富卡：自己现金最少且与未藏私房钱的富豪差距悬殊
  if ((p.props.equal || 0) > 0) {
    const alive = alivePlayers();
    const pool = alive.filter(q => !q.piggy);
    if (pool.length >= 3) {
      const sorted = pool.slice().sort((a, b) => a.money - b.money);
      if (sorted[0] === p && sorted[0].money < sorted[sorted.length - 1].money * 0.4) use('equal');
    }
  }
  return acts;
}
