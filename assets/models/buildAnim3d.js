/* =====================================================================================
 * 富贵人生 —— 建筑升级工地动画 v2.1（buildAnim3d.js）
 * -------------------------------------------------------------------------------------
 * 工艺基准：对齐 props3d 的建筑细节拆分粒度（围挡/基坑/塔吊/退台楼体/脚手架/扬尘）。
 *
 * 性能策略：
 *   · 所有静态部件使用共享单位 BoxGeometry + InstancedMesh 按材质归批
 *   · 仅对主轮廓批次（主体混凝土、围挡面板、塔吊主桁架）开启 castShadow，小细节/脚手架/地下基坑关闭阴影
 *   · 共享探照灯光锥几何/材质；销毁时完整释放 InstancedMesh 与扬尘 BufferGeometry/ShaderMaterial
 *
 * 动 / 静分离：
 *   · 围挡（四面各自成组）—— 升起时整组平移
 *   · 楼体（每层各自成组）—— 生长时整层 scale.y（低层裙楼 + 上部 76% 塔楼退台）
 *   · 脚手架（每层各自成组）—— 按进度显隐整层，随退台收窄贴合立面
 *   · 塔吊 —— 独立 Group，可回转，吊钩独立升降，吊臂探照灯向下投射
 *
 * 依赖：THREE r147；不依赖项目内其它模块。
 * ==================================================================================== */
(function () {
  'use strict';

  if (typeof THREE === 'undefined') {
    if (typeof console !== 'undefined') console.error('[buildAnim3d] THREE 未定义');
    return;
  }

  /* ================= 参数 ================= */
  var CFG = {
    duration: 12.0,          // 总时长（节拍从容）
    maxConcurrent: 2,
    lotHalf: 1.16,           // 场地半宽（地产格 2.5，留边防穿模）
    layerH: 0.34,            // 标准层高
    pitDepth: 0.62,          // 基坑深度
    fenceH: 0.42,            // 围挡高度（露出内部施工体量）
    craneH: 2.9              // 塔吊高度
  };

  /* 时间轴（占总时长比例） */
  var T = {
    fenceStart: 0.02, fenceSpan: 0.16,
    pitStart: 0.16, pitEnd: 0.36,
    craneStart: 0.30, craneRise: 0.14,
    bodyStart: 0.36, bodyEnd: 0.74,
    scafStart: 0.38, scafRise: 0.42,
    scafDownStart: 0.84, scafDownEnd: 0.95,
    hookStart: 0.42, hookEnd: 0.80,
    settleEnd: 1.0
  };

  /* ================= 基础工具 ================= */
  var PI = Math.PI;
  function C(hex) { return new THREE.Color(hex).convertSRGBToLinear(); }
  function clamp01(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
  function easyOut(k) { return 1 - (1 - k) * (1 - k); }
  function easyInOut(k) { return k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; }

  function stdMat(hex, o) {
    o = o || {};
    var m = new THREE.MeshStandardMaterial({
      color: C(hex),
      roughness: o.rough != null ? o.rough : 0.85,
      metalness: o.metal != null ? o.metal : 0.06,
      transparent: !!o.transparent,
      opacity: o.opacity != null ? o.opacity : 1,
      side: o.side || THREE.FrontSide
    });
    if (o.emi) { m.emissive = C(o.emi); m.emissiveIntensity = o.emiI != null ? o.emiI : 1; }
    return m;
  }

  /* ================= 材质库（全局共享，只创建一次） ================= */
  var MATS = null;
  function mats() {
    if (MATS) return MATS;
    MATS = {
      concrete: stdMat('#cfd3d6', { rough: 0.92, metal: 0.02 }),
      concreteDark: stdMat('#a6acb1', { rough: 0.95, metal: 0.02 }),
      steel: stdMat('#b9c2c9', { rough: 0.42, metal: 0.62 }),
      steelDark: stdMat('#7f8a92', { rough: 0.5, metal: 0.6 }),
      fenceBlue: stdMat('#2f6fb3', { rough: 0.62, metal: 0.1 }),
      fenceWhite: stdMat('#e6ebf0', { rough: 0.68, metal: 0.06 }),
      fencePost: stdMat('#3a4a56', { rough: 0.55, metal: 0.35 }),
      warn: stdMat('#e8a91f', { rough: 0.6, metal: 0.12 }),
      warnDark: stdMat('#26282b', { rough: 0.7, metal: 0.1 }),
      soil: stdMat('#7a5a3e', { rough: 0.98, metal: 0 }),
      soilDark: stdMat('#5b422c', { rough: 0.99, metal: 0 }),
      scaffold: stdMat('#c85a2a', { rough: 0.55, metal: 0.4 }),
      plank: stdMat('#b08a52', { rough: 0.9, metal: 0.02 }),
      net: stdMat('#2f8f5b', { rough: 0.8, metal: 0.05, transparent: true, opacity: 0.24, side: THREE.DoubleSide }),
      glassDark: stdMat('#3d4d5a', { rough: 0.3, metal: 0.4 }),
      lamp: stdMat('#ffb020', { rough: 0.35, metal: 0.15, emi: '#ffb020', emiI: 1.8 }),
      coneLight: new THREE.MeshBasicMaterial({
        color: 0xffe0a0, transparent: true, opacity: 0.16,
        side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending
      })
    };
    return MATS;
  }

  /* ================= 共享几何体（只创建一次） ================= */
  var GEO = null;
  function geoLib() {
    if (GEO) return GEO;
    GEO = {
      box: new THREE.BoxGeometry(1, 1, 1),
      lampCone: new THREE.ConeGeometry(0.11, 0.34, 8, 1, true)
    };
    return GEO;
  }

  /* 复用临时数学对象，避免 build 时重复分配 */
  var _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _eu = new THREE.Euler();
  var _v = new THREE.Vector3(), _sc = new THREE.Vector3(), _col = new THREE.Color();

  function Batch(mat, opts) {
    this.mat = mat;
    this.items = [];
    this.cast = !opts || opts.cast !== false;
    this.receive = !opts || opts.receive !== false;
    this.mesh = null;
  }
  Batch.prototype.box = function (w, h, d, x, y, z, o) {
    this.items.push({
      w: w, h: h, d: d, x: x, y: y, z: z,
      rx: (o && o.rx) || 0, ry: (o && o.ry) || 0, rz: (o && o.rz) || 0,
      color: (o && o.color) || null
    });
    return this;
  };
  Batch.prototype.build = function (parent) {
    var list = this.items;
    if (!list.length) return null;
    var mesh = new THREE.InstancedMesh(geoLib().box, this.mat, list.length);
    mesh.castShadow = this.cast;
    mesh.receiveShadow = this.receive;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      _eu.set(it.rx, it.ry, it.rz);
      _q.setFromEuler(_eu);
      _v.set(it.x, it.y, it.z);
      _sc.set(it.w, it.h, it.d);
      _m4.compose(_v, _q, _sc);
      mesh.setMatrixAt(i, _m4);
      if (it.color) { _col.set(it.color); mesh.setColorAt(i, _col); }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    if (parent) parent.add(mesh);
    this.mesh = mesh;
    return mesh;
  };
  Batch.prototype.dispose = function () {
    if (this.mesh) {
      try { this.mesh.dispose(); } catch (e) { /* ignore */ }
      this.mesh = null;
    }
    this.items.length = 0;
  };

  /* =====================================================================================
   * 部件工厂 —— 按 props3d 的拆分粒度
   * ==================================================================================== */

  /* ---------- 围挡单面 ---------- */
  function buildFenceSide(L, H, B) {
    B.concrete.box(L, 0.13, 0.12, 0, 0.065, 0);
    var segN = Math.round(L / 0.46);
    for (var s = 1; s < segN; s++) {
      B.concreteDark.box(0.012, 0.13, 0.125, -L / 2 + (L / segN) * s, 0.065, 0);
    }

    var posts = Math.max(2, Math.round(L / 0.55) + 1);
    for (var p = 0; p < posts; p++) {
      var px = -L / 2 + (L / (posts - 1)) * p;
      B.fencePost.box(0.075, H, 0.075, px, H / 2 + 0.13, 0);
      B.fencePost.box(0.095, 0.028, 0.095, px, H + 0.145, 0);
      B.fencePost.box(0.09, 0.04, 0.09, px, 0.15, 0);
    }

    var bay = L / (posts - 1);
    for (var b = 0; b < posts - 1; b++) {
      var cx = -L / 2 + bay * (b + 0.5);
      var mb = (b % 2 === 0) ? B.fenceBlue : B.fenceWhite;
      var pw = bay - 0.075;
      [[0.24, 0.44], [0.70, 0.42]].forEach(function (pb) {
        var py = 0.13 + H * pb[0], ph = H * pb[1];
        mb.box(pw, ph, 0.035, cx, py, 0);
        var fw = pw - 0.035, fh = ph - 0.035;
        B.fencePost.box(fw, 0.011, 0.042, cx, py + ph / 2 - 0.008, 0.004);
        B.fencePost.box(fw, 0.011, 0.042, cx, py - ph / 2 + 0.008, 0.004);
        B.fencePost.box(0.011, fh, 0.042, cx - pw / 2 + 0.009, py, 0.004);
        B.fencePost.box(0.011, fh, 0.042, cx + pw / 2 - 0.009, py, 0.004);
        [[-1, 1], [1, 1], [-1, -1], [1, -1]].forEach(function (q) {
          B.warnDark.box(0.013, 0.013, 0.046, cx + q[0] * (pw / 2 - 0.022), py + q[1] * (ph / 2 - 0.022), 0.004);
        });
      });
      B.fencePost.box(bay - 0.06, 0.022, 0.05, cx, 0.13 + H * 0.475, 0);
      var diagLen = Math.sqrt(Math.pow(bay - 0.12, 2) + Math.pow(H * 0.42, 2));
      B.fencePost.box(diagLen, 0.016, 0.03, cx, 0.13 + H * 0.26, 0.032,
        { rz: Math.atan2(H * 0.42, bay - 0.12) });
    }
    for (var pl = 0; pl < posts; pl++) {
      var plx = -L / 2 + (L / (posts - 1)) * pl;
      B.fencePost.box(0.055, 0.03, 0.055, plx, 0.13 + H + 0.048, 0);
      B.warn.box(0.03, 0.014, 0.058, plx, 0.13 + H + 0.032, 0.002);
    }
    [-L * 0.26, L * 0.26].forEach(function (sx2) {
      B.fenceWhite.box(0.24, 0.135, 0.012, sx2, 0.13 + H * 0.47, 0.045);
      B.fenceBlue.box(0.212, 0.108, 0.014, sx2, 0.13 + H * 0.47, 0.048);
      for (var tl = 0; tl < 3; tl++) {
        B.fenceWhite.box(0.15, 0.012, 0.016, sx2, 0.13 + H * 0.47 + (tl - 1) * 0.028, 0.052);
      }
    });

    B.concreteDark.box(L, 0.035, 0.07, 0, 0.13 + H + 0.017, 0);

    var refN = Math.floor(L / 0.18);
    for (var r = 0; r < refN; r++) {
      var rx = -L / 2 + 0.09 + r * 0.18;
      ((r % 2 === 0) ? B.warn : B.warnDark).box(0.17, 0.055, 0.014, rx, 0.185, 0.062);
    }
  }

  /* ---------- 围挡大门（双开 + 门柱 + 门楣 + 标语牌）---------- */
  function buildGate(B) {
    var gw = 0.66, gh = 0.8;
    [-1, 1].forEach(function (s) {
      B.fencePost.box(0.1, gh + 0.16, 0.1, s * gw / 2, (gh + 0.16) / 2, 0);
      B.fencePost.box(0.13, 0.035, 0.13, s * gw / 2, gh + 0.18, 0);
      B.concreteDark.box(0.16, 0.05, 0.16, s * gw / 2, 0.025, 0);
    });
    B.fencePost.box(gw + 0.2, 0.075, 0.09, 0, gh + 0.13, 0);
    B.fenceWhite.box(gw + 0.02, 0.19, 0.02, 0, gh + 0.26, 0.02);
    B.fenceBlue.box(gw + 0.06, 0.022, 0.026, 0, gh + 0.35, 0.022);
    B.fenceBlue.box(gw + 0.06, 0.022, 0.026, 0, gh + 0.17, 0.022);
    for (var i = 0; i < 4; i++) B.fenceBlue.box(0.055, 0.09, 0.028, -0.21 + i * 0.14, gh + 0.26, 0.024);
    [-1, 1].forEach(function (s) {
      var w = gw / 2 - 0.015;
      var cx = s * (gw / 4);
      B.fenceBlue.box(w, 0.62, 0.03, cx, 0.46, 0);
      B.fenceWhite.box(w - 0.03, 0.56, 0.012, cx, 0.46, 0.022);
      for (var k = 0; k < 3; k++) B.fenceBlue.box(w - 0.03, 0.028, 0.016, cx, 0.27 + k * 0.19, 0.03);
      B.fenceBlue.box(Math.sqrt(w * w + 0.25) * 0.92, 0.022, 0.016, cx, 0.46, 0.03,
        { rz: s * Math.atan2(0.5, w) });
    });
  }

  /* ---------- 楼体单层（柱网 + 梁 + 楼板 + 外墙窗洞 + 核心筒）---------- */
  function buildFloor(B, half, y, isTop, opt) {
    opt = opt || {};
    var tierW = opt.tierW != null ? opt.tierW : 1;
    var inner = half * 0.82 * tierW;
    var slabT = 0.05;
    B.concrete.box(inner, slabT, inner, 0, y, 0);
    B.concreteDark.box(inner + 0.06, 0.018, inner + 0.06, 0, y - slabT / 2, 0);

    var colR = inner / 2 - 0.075;
    var positions = [
      [-colR, -colR], [colR, -colR], [-colR, colR], [colR, colR],
      [0, -colR], [0, colR], [-colR, 0], [colR, 0]
    ];
    var colH = CFG.layerH - slabT;
    for (var i = 0; i < positions.length; i++) {
      var pp = positions[i];
      B.concrete.box(0.085, colH, 0.085, pp[0], y + colH / 2, pp[1]);
      B.concreteDark.box(0.1, 0.02, 0.1, pp[0], y + colH - 0.01, pp[1]);
    }

    var beamY = y + colH - 0.035;
    B.concreteDark.box(inner, 0.055, 0.06, 0, beamY, -colR);
    B.concreteDark.box(inner, 0.055, 0.06, 0, beamY, colR);
    B.concreteDark.box(0.06, 0.055, inner, -colR, beamY, 0);
    B.concreteDark.box(0.06, 0.055, inner, colR, beamY, 0);
    B.concreteDark.box(inner * 0.92, 0.04, 0.045, 0, beamY, 0);

    var wallT = 0.035;
    var winW = inner * 0.26, winH = colH * 0.46;
    for (var side = 0; side < 4; side++) {
      var ang = side * PI / 2;
      var sx = Math.sin(ang) * (inner / 2);
      var sz = Math.cos(ang) * (inner / 2);
      B.concreteDark.box(inner, colH * 0.96, wallT, sx, y + colH * 0.5, sz, { ry: ang });
      for (var w = -1; w <= 1; w += 2) {
        var ox = sx + Math.cos(ang) * (winW * 0.62) * w;
        var oz = sz - Math.sin(ang) * (winW * 0.62) * w;
        B.glassDark.box(winW, winH, 0.02, ox, y + colH * 0.5, oz, { ry: ang });
        for (var mull = -1; mull <= 1; mull++) {
          B.fencePost.box(0.012, winH, 0.024,
            ox + Math.cos(ang) * (winW / 3) * mull,
            y + colH * 0.5,
            oz - Math.sin(ang) * (winW / 3) * mull, { ry: ang });
        }
        B.concrete.box(winW + 0.05, 0.022, 0.05, ox, y + colH * 0.5 - winH / 2 - 0.011, oz, { ry: ang });
        B.concrete.box(winW + 0.05, 0.026, 0.045, ox, y + colH * 0.5 + winH / 2 + 0.013, oz, { ry: ang });
      }
    }

    B.concreteDark.box(inner * 0.3, colH, inner * 0.3, 0, y + colH / 2, 0);

    var ac = inner / 2 + 0.012;
    [[ac, ac], [ac, -ac], [-ac, ac], [-ac, -ac]].forEach(function (q) {
      B.concreteDark.box(0.062, colH, 0.062, q[0], y + colH / 2, q[1]);
    });

    var wl = inner + 0.1;
    B.concrete.box(wl, 0.026, 0.04, 0, y + colH + 0.012, -inner / 2, {});
    B.concrete.box(wl, 0.026, 0.04, 0, y + colH + 0.012, inner / 2, {});
    B.concrete.box(0.04, 0.026, wl, -inner / 2, y + colH + 0.012, 0, {});
    B.concrete.box(0.04, 0.026, wl, inner / 2, y + colH + 0.012, 0, {});

    var ppx = inner / 2 + 0.035, ppz = inner / 2 - 0.05;
    B.steel.box(0.028, colH, 0.028, ppx, y + colH / 2, ppz);
    for (var pcl = 0; pcl < 3; pcl++) {
      B.concreteDark.box(0.05, 0.018, 0.05, ppx, y + colH * (0.2 + pcl * 0.3), ppz);
    }

    for (var side2 = 0; side2 < 4; side2++) {
      var ang2 = side2 * PI / 2;
      var ox2 = Math.sin(ang2) * (inner / 2 + 0.028);
      var oz2 = Math.cos(ang2) * (inner / 2 + 0.028);
      var nRib = 4;
      for (var rb2 = 0; rb2 < nRib; rb2++) {
        var t2 = (rb2 / (nRib - 1) - 0.5) * inner * 0.82;
        B.plank.box(0.022, colH * 0.9, 0.022,
          ox2 + Math.cos(ang2) * t2, y + colH * 0.47, oz2 - Math.sin(ang2) * t2, { ry: ang2 });
      }
      B.plank.box(inner * 0.9, 0.024, 0.026, ox2, y + colH * 0.28, oz2, { ry: ang2 });
      B.plank.box(inner * 0.9, 0.024, 0.026, ox2, y + colH * 0.66, oz2, { ry: ang2 });
    }

    if (isTop) {
      for (var sr = 0; sr < 8; sr++) {
        var sa = (sr / 8) * PI * 2;
        var srr = inner * 0.34;
        B.steelDark.box(0.009, 0.075, 0.009,
          Math.cos(sa) * srr, y + colH + 0.037, Math.sin(sa) * srr);
      }
      var ry = y + colH;
      var pr = inner / 2 - 0.02, ph2 = 0.085;
      B.concreteDark.box(inner, ph2, 0.035, 0, ry + ph2 / 2, -pr);
      B.concreteDark.box(inner, ph2, 0.035, 0, ry + ph2 / 2, pr);
      B.concreteDark.box(0.035, ph2, inner, -pr, ry + ph2 / 2, 0);
      B.concreteDark.box(0.035, ph2, inner, pr, ry + ph2 / 2, 0);
      B.concrete.box(inner * 0.3, 0.16, inner * 0.3, 0, ry + 0.08, -inner * 0.16);
      B.concreteDark.box(inner * 0.32, 0.02, inner * 0.32, 0, ry + 0.17, -inner * 0.16);
      for (var ac2 = 0; ac2 < 2; ac2++) {
        var ax = (ac2 ? 1 : -1) * inner * 0.24, az = inner * 0.18;
        B.steel.box(0.14, 0.09, 0.1, ax, ry + 0.045, az);
        for (var gr = 0; gr < 3; gr++) {
          B.steelDark.box(0.13, 0.008, 0.012, ax, ry + 0.095, az - 0.03 + gr * 0.03);
        }
      }
      var wx2 = inner * 0.22, wz2 = -inner * 0.22;
      for (var wt = 0; wt < 4; wt++) {
        B.steel.box(0.055, 0.1, 0.055, wx2 + (wt % 2 ? 0.05 : -0.05), ry + 0.05, wz2 + (wt < 2 ? 0.05 : -0.05));
      }
      B.steel.box(0.16, 0.13, 0.16, wx2, ry + 0.16, wz2);
      B.steelDark.box(0.17, 0.016, 0.17, wx2, ry + 0.228, wz2);
    }
  }

  /* ---------- 脚手架单层（立杆 + 横杆 + 斜撑 + 扣件 + 脚手板 + 安全网）---------- */
  function buildScafFloor(Bscaf, Bplank, Bnet, scafOff, layerH) {
    var postW = 0.032;
    var ps = [
      [-scafOff, -scafOff], [scafOff, -scafOff], [-scafOff, scafOff], [scafOff, scafOff],
      [0, -scafOff], [0, scafOff], [-scafOff, 0], [scafOff, 0]
    ];
    for (var i = 0; i < ps.length; i++) {
      Bscaf.box(postW, layerH, postW, ps[i][0], layerH / 2, ps[i][1]);
      Bscaf.box(postW + 0.018, 0.02, postW + 0.018, ps[i][0], layerH, ps[i][1]);
      Bscaf.box(postW + 0.018, 0.02, postW + 0.018, ps[i][0], 0, ps[i][1]);
    }
    for (var s = 0; s < 4; s++) {
      var ang = s * PI / 2;
      var sx = Math.sin(ang) * scafOff, sz = Math.cos(ang) * scafOff;
      [0.14, 0.86].forEach(function (f) {
        Bscaf.box(scafOff * 2 + 0.03, 0.026, 0.026, sx, layerH * f, sz, { ry: ang });
      });
      var diag = Math.sqrt(4 * scafOff * scafOff + Math.pow(layerH * 0.72, 2));
      Bscaf.box(diag, 0.02, 0.02, sx, layerH * 0.5, sz,
        { ry: ang, rz: (s % 2 ? 1 : -1) * Math.atan2(layerH * 0.72, scafOff * 2) });
      Bnet.box(scafOff * 2, layerH * 0.55, 0.008, sx * 1.03, layerH * 0.30, sz * 1.03, { ry: ang });
    }
    [-1, 1].forEach(function (sd) {
      for (var k = 0; k < 3; k++) {
        Bplank.box(0.16, 0.016, scafOff * 1.7, sd * (scafOff - 0.1), 0.012, (k - 1) * 0.2);
      }
    });
  }

  /* ---------- 基坑（坑底 + 分层坑壁 + 支护桩 + 冠梁 + 排水沟 + 坡道）---------- */
  function buildPit(B, half, depth) {
    B.soilDark.box(half * 1.9, 0.06, half * 1.9, 0, -depth, 0);
    for (var s = 0; s < 4; s++) {
      var ang = s * PI / 2;
      var sx = Math.sin(ang) * (half * 0.95), sz = Math.cos(ang) * (half * 0.95);
      B.soil.box(half * 1.9, depth * 0.45, 0.06, sx, -depth * 0.78, sz, { ry: ang });
      B.soilDark.box(half * 1.9, depth * 0.55, 0.06, sx, -depth * 0.28, sz, { ry: ang });
      B.concreteDark.box(half * 1.96, 0.05, 0.1, sx, -0.025, sz, { ry: ang });
      for (var p = 0; p < 5; p++) {
        var t = (p / 4 - 0.5) * half * 1.7;
        B.concrete.box(0.055, depth * 0.5, 0.055,
          sx + Math.cos(ang) * t, -depth * 0.3, sz - Math.sin(ang) * t, { ry: ang });
      }
    }
    B.concreteDark.box(half * 1.5, 0.035, 0.05, 0, -depth + 0.05, -half * 0.72);
    for (var st = 0; st < 5; st++) {
      B.soil.box(0.34, depth / 5 + 0.012, 0.5, half * 0.62,
        -depth + (st + 0.5) * (depth / 5), half * (0.34 - st * 0.09));
    }
  }

  /* ---------- 塔吊（桁架塔身 + 回转 + 吊臂 + 配重 + 向下探照光锥 + 吊钩）---------- */
  function buildCrane(Bst, Bdk, H) {
    var M = mats();
    var g = new THREE.Group();
    var segH = 0.42, segs = Math.max(4, Math.round(H / segH));
    var w = 0.16;
    for (var s = 0; s < segs; s++) {
      var y0 = s * segH;
      var corners = [[-w, -w], [w, -w], [-w, w], [w, w]];
      for (var c = 0; c < 4; c++) Bst.box(0.022, segH, 0.022, corners[c][0], y0 + segH / 2, corners[c][1]);
      Bst.box(w * 2, 0.016, 0.016, 0, y0 + segH, -w);
      Bst.box(w * 2, 0.016, 0.016, 0, y0 + segH, w);
      Bst.box(0.016, 0.016, w * 2, -w, y0 + segH, 0);
      Bst.box(0.016, 0.016, w * 2, w, y0 + segH, 0);
      var dl = Math.sqrt(4 * w * w + segH * segH);
      Bst.box(dl * 0.96, 0.014, 0.014, 0, y0 + segH / 2, (s % 2 ? w : -w),
        { rz: (s % 2 ? 1 : -1) * Math.atan2(w * 2, segH) });
    }
    var topY = segs * segH;

    Bdk.box(0.34, 0.05, 0.34, 0, topY + 0.025, 0);
    Bdk.box(0.28, 0.03, 0.28, 0, topY + 0.055, 0);
    Bst.box(0.14, 0.12, 0.12, 0.16, topY + 0.12, 0);
    Bdk.box(0.15, 0.02, 0.13, 0.16, topY + 0.185, 0);

    var jibL = 0.95, jibY = topY + 0.10;
    Bst.box(0.03, 0.03, jibL, 0, jibY + 0.045, jibL / 2);
    Bst.box(0.03, 0.03, jibL, 0, jibY - 0.045, jibL / 2);
    Bst.box(0.03, 0.03, jibL, 0.05, jibY, jibL / 2);
    Bst.box(0.03, 0.03, jibL, -0.05, jibY, jibL / 2);
    for (var j = 1; j < 7; j++) {
      var jz = (jibL / 7) * j;
      Bst.box(0.012, 0.1, 0.012, 0, jibY, jz);
      Bst.box(0.06, 0.012, 0.012, 0, jibY + 0.045, jz);
    }
    var cjL = 0.42;
    Bst.box(0.035, 0.035, cjL, 0, jibY, -cjL / 2);
    Bst.box(0.035, 0.035, cjL, 0.05, jibY - 0.05, -cjL / 2);
    for (var cw = 0; cw < 3; cw++) Bdk.box(0.13, 0.075, 0.06, 0, jibY - 0.09, -cjL + 0.09 + cw * 0.08);
    Bst.box(0.03, 0.22, 0.03, 0, topY + 0.16, 0);
    Bst.box(0.012, 0.012, jibL * 0.9, 0, topY + 0.26, jibL * 0.45, { rx: 0.16 });
    Bst.box(0.012, 0.012, cjL * 0.9, 0, topY + 0.26, -cjL * 0.45, { rx: -0.36 });

    Bst.build(g);
    Bdk.build(g);

    /* 吊臂探照灯：灯体 + 浅黄光锥（ConeGeometry 默认尖顶在 +y、底面在 -y，自然向下扩散） */
    var lampGroup = new THREE.Group();
    var lampMB = new Batch(M.lamp, { cast: false, receive: false });
    lampMB.box(0.045, 0.03, 0.045, 0, 0, 0);
    lampMB.build(lampGroup);
    var cone = new THREE.Mesh(geoLib().lampCone, M.coneLight);
    cone.position.y = -0.18;
    lampGroup.add(cone);
    lampGroup.position.set(0, jibY - 0.02, jibL * 0.62);
    g.add(lampGroup);

    /* 吊钩（独立组，随动） */
    var hook = new THREE.Group();
    var hkB = new Batch(M.steelDark, { cast: false, receive: false });
    hkB.box(0.008, 0.34, 0.008, 0, -0.17, 0);
    hkB.box(0.05, 0.05, 0.03, 0, -0.36, 0);
    hkB.box(0.03, 0.03, 0.03, 0, -0.40, 0);
    hkB.build(hook);
    hook.position.set(0, jibY - 0.05, jibL * 0.78);
    g.add(hook);

    return { group: g, hook: hook, lamp: lampGroup, cone: cone, batches: [Bst, Bdk, lampMB, hkB], topY: topY, jibY: jibY, jibL: jibL };
  }

  /* ---------- 尘土粒子（Points + 自定义 shader，1 drawCall，支持 DPR 缩放）---------- */
  function buildDust(count, spread, height) {
    var geo = new THREE.BufferGeometry();
    var pos = new Float32Array(count * 3);
    var phase = new Float32Array(count);
    var size = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      var a = Math.random() * PI * 2;
      var r = Math.sqrt(Math.random()) * spread;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = Math.random() * height * 0.2;
      pos[i * 3 + 2] = Math.sin(a) * r;
      phase[i] = Math.random();
      size[i] = 0.6 + Math.random() * 1.4;
    }
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));

    var dpr = 1;
    try { dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1); } catch (e) { /* ignore */ }
    var mat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uHeight: { value: height },
        uDpr: { value: dpr },
        uColor: { value: new THREE.Color('#b9a389') },
        uOpacity: { value: 0.5 }
      },
      vertexShader: [
        'attribute float aPhase;',
        'attribute float aSize;',
        'uniform float uTime;',
        'uniform float uHeight;',
        'uniform float uDpr;',
        'varying float vAlpha;',
        'void main() {',
        '  vec3 p = position;',
        '  float t = fract(uTime * 0.18 + aPhase);',
        '  p.y += t * uHeight;',
        '  p.x += sin(uTime * 0.8 + aPhase * 12.0) * 0.05 * t;',
        '  p.z += cos(uTime * 0.7 + aPhase * 9.0) * 0.05 * t;',
        '  vAlpha = (1.0 - t) * smoothstep(0.0, 0.12, t);',
        '  vec4 mv = modelViewMatrix * vec4(p, 1.0);',
        '  gl_PointSize = aSize * 38.0 * uDpr / max(0.15, -mv.z);',
        '  gl_Position = projectionMatrix * mv;',
        '}'
      ].join('\n'),
      fragmentShader: [
        'uniform vec3 uColor;',
        'uniform float uOpacity;',
        'varying float vAlpha;',
        'void main() {',
        '  vec2 d = gl_PointCoord - vec2(0.5);',
        '  float m = 1.0 - smoothstep(0.25, 0.5, length(d));',
        '  if (m <= 0.01) discard;',
        '  gl_FragColor = vec4(uColor, m * vAlpha * uOpacity);',
        '}'
      ].join('\n'),
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending
    });

    var pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false;
    return { points: pts, mat: mat, geo: geo };
  }

  /* =====================================================================================
   * 动画实例
   * ==================================================================================== */
  function createInstance(opts) {
    var M = mats();
    var half = CFG.lotHalf;
    var targetH = opts.targetHeight || 3.0;
    var layers = Math.max(4, Math.round(targetH / CFG.layerH));

    var root = new THREE.Group();
    root.position.set(opts.x, opts.y || 0, opts.z);
    root.rotation.y = opts.rot || 0;

    /* ---- 地面（含碎砖土堆） ---- */
    var groundB = new Batch(M.soil, { cast: false });
    groundB.box(half * 2, 0.1, half * 2, 0, -0.05, 0);
    for (var d = 0; d < 9; d++) {
      var ang0 = d * 0.7, rad = half * (0.72 + (d % 3) * 0.09);
      groundB.box(0.07 + (d % 3) * 0.02, 0.05 + (d % 2) * 0.02, 0.06,
        Math.sin(ang0) * rad, 0.02, Math.cos(ang0) * rad, { ry: ang0 });
    }
    var groundMesh = groundB.build(root);

    /* ---- 基坑（地下坑壁不投射地面阴影） ---- */
    var pitG = new THREE.Group();
    var pitB = {
      soil: new Batch(M.soil, { cast: false }),
      soilDark: new Batch(M.soilDark, { cast: false }),
      concrete: new Batch(M.concrete, { cast: false }),
      concreteDark: new Batch(M.concreteDark, { cast: false })
    };
    buildPit(pitB, half, CFG.pitDepth);
    Object.keys(pitB).forEach(function (k) { pitB[k].build(pitG); });
    pitG.visible = false;
    root.add(pitG);

    /* ---- 围挡四面（仅主面板/基座投阴影，小铆钉/警示条/边框不投阴影） ---- */
    var fenceSideLen = half * 2 - 0.02;
    var fenceGroups = [];
    for (var fs = 0; fs < 4; fs++) {
      var fg = new THREE.Group();
      var fB = {
        concrete: new Batch(M.concrete),
        concreteDark: new Batch(M.concreteDark, { cast: false }),
        fenceBlue: new Batch(M.fenceBlue),
        fenceWhite: new Batch(M.fenceWhite),
        fencePost: new Batch(M.fencePost, { cast: false }),
        warn: new Batch(M.warn, { cast: false }),
        warnDark: new Batch(M.warnDark, { cast: false })
      };
      buildFenceSide(fenceSideLen, CFG.fenceH, fB);
      if (fs === 0) buildGate(fB);
      var inner = new THREE.Group();
      Object.keys(fB).forEach(function (k) { fB[k].build(inner); });
      inner.position.z = half - 0.012;
      fg.add(inner);
      fg.position.set(0, -CFG.fenceH * 1.6, 0);
      fg.rotation.y = fs * PI / 2;
      fg.visible = false;
      root.add(fg);
      fenceGroups.push({ g: fg, b: fB });
    }

    /* ---- 楼体逐层（裙楼退台：低 3 层宽，上部塔楼收窄到 76%；小细节关阴影） ---- */
    var podiumCut = Math.min(3, layers - 3);
    var floorGroups = [];
    for (var li = 0; li < layers; li++) {
      var lg = new THREE.Group();
      var lB = {
        concrete: new Batch(M.concrete),
        concreteDark: new Batch(M.concreteDark),
        glassDark: new Batch(M.glassDark, { cast: false }),
        fencePost: new Batch(M.fencePost, { cast: false }),
        steel: new Batch(M.steel, { cast: false }),
        steelDark: new Batch(M.steelDark, { cast: false }),
        plank: new Batch(M.plank, { cast: false })
      };
      var isPodium = li < podiumCut;
      buildFloor(lB, half, 0, li === layers - 1, { tierW: isPodium ? 1.0 : 0.76 });
      Object.keys(lB).forEach(function (k) { lB[k].build(lg); });
      lg.position.y = li * CFG.layerH;
      lg.scale.y = 0.001;
      lg.visible = false;
      root.add(lg);
      floorGroups.push({ g: lg, b: lB });
    }

    /* ---- 脚手架逐层（随退台收窄贴合塔楼外墙） ---- */
    var scafGroups = [];
    for (var si = 0; si < layers; si++) {
      var sg = new THREE.Group();
      var sB = {
        scaffold: new Batch(M.scaffold, { cast: false }),
        plank: new Batch(M.plank, { cast: false }),
        net: new Batch(M.net, { cast: false, receive: false })
      };
      var scafTierW = (si < podiumCut) ? 1.0 : 0.76;
      var scafOff = half * 0.82 * scafTierW / 2 + 0.12;
      buildScafFloor(sB.scaffold, sB.plank, sB.net, scafOff, CFG.layerH);
      Object.keys(sB).forEach(function (k) { sB[k].build(sg); });
      sg.position.y = si * CFG.layerH;
      sg.visible = false;
      root.add(sg);
      scafGroups.push({ g: sg, b: sB });
    }

    /* ---- 塔吊 ---- */
    var crane = buildCrane(new Batch(M.steel), new Batch(M.steelDark, { cast: false }), CFG.craneH);
    crane.group.position.set(-half * 0.82, 0, -half * 0.82);
    crane.group.scale.y = 0.001;
    crane.group.visible = false;
    root.add(crane.group);

    /* ---- 工地扬尘（基坑边角与场地低空浮尘） ---- */
    var dusts = [];
    function addDust(x, z, cnt, spread, hgt) {
      var d0 = buildDust(cnt, spread, hgt);
      d0.points.position.set(x, 0.02, z);
      d0.points.visible = false;
      root.add(d0.points);
      dusts.push(d0);
    }
    addDust(half * 0.42, half * 0.34, 42, 0.28, 0.62);    // 东角土方扬尘
    addDust(-half * 0.44, half * 0.30, 32, 0.22, 0.50);   // 西角施工扬尘
    addDust(0, 0, 38, half * 0.85, 0.85);                 // 场地低空浮尘

    /* ---- 警示灯（围挡四角） ---- */
    var lampB = new Batch(M.lamp, { cast: false, receive: false });
    var lc = half - 0.05;
    [[lc, lc], [lc, -lc], [-lc, lc], [-lc, -lc]].forEach(function (q) {
      lampB.box(0.045, 0.045, 0.045, q[0], 0.13 + CFG.fenceH + 0.055, q[1]);
    });
    var lampMesh = lampB.build(root);
    if (lampMesh) lampMesh.visible = false;

    return {
      root: root, opts: opts || {}, t: 0, dur: CFG.duration,
      layers: layers, targetH: layers * CFG.layerH, done: false,
      h: {
        layers: layers,
        groundMesh: groundMesh, pitMesh: pitG,
        fenceGroups: fenceGroups, floorGroups: floorGroups, scafGroups: scafGroups,
        crane: crane, lampMesh: lampMesh, dusts: dusts,
        batches: { ground: groundB, pit: pitB, lamp: lampB }
      }
    };
  }

  /* =====================================================================================
   * 逐帧
   * ==================================================================================== */
  var worldT = 0;

  function tickInstance(inst, dt) {
    inst.t += dt;
    var p = clamp01(inst.t / inst.dur);
    var h = inst.h;

    if (p >= T.fenceStart) {
      var fp = clamp01((p - T.fenceStart) / T.fenceSpan);
      for (var i = 0; i < 4; i++) {
        var fg = h.fenceGroups[i];
        var local = clamp01((fp - i * 0.11) / 0.62);
        if (local > 0) {
          if (!fg.g.visible) fg.g.visible = true;
          fg.g.position.y = -CFG.fenceH * 1.6 * (1 - easyOut(local));
        }
      }
    }

    var pitP = clamp01((p - T.pitStart) / (T.pitEnd - T.pitStart));
    if (pitP > 0) {
      var pe = easyInOut(pitP);
      if (h.groundMesh) h.groundMesh.position.y = -CFG.pitDepth * pe;
      if (h.pitMesh) {
        if (!h.pitMesh.visible && pe > 0.04) h.pitMesh.visible = true;
        h.pitMesh.position.y = -CFG.pitDepth * pe * 0.12;
      }
    }

    var crP = clamp01((p - T.craneStart) / T.craneRise);
    if (crP > 0 && h.crane) {
      if (!h.crane.group.visible) h.crane.group.visible = true;
      h.crane.group.scale.y = Math.max(0.001, easyOut(crP));
    }

    if (p >= T.bodyStart) {
      var bp = clamp01((p - T.bodyStart) / (T.bodyEnd - T.bodyStart));
      var total = h.layers * bp;
      for (var li = 0; li < h.layers; li++) {
        var fgr = h.floorGroups[li];
        var grow = clamp01(total - li);
        if (grow > 0.001) {
          if (!fgr.g.visible) fgr.g.visible = true;
          fgr.g.scale.y = Math.max(0.001, easyOut(grow));
          fgr.g.position.y = li * CFG.layerH;
        }
      }
    }

    if (p >= T.scafStart) {
      var scafTop = h.layers * clamp01((p - T.scafStart) / T.scafRise);
      var downP = clamp01((p - T.scafDownStart) / (T.scafDownEnd - T.scafDownStart));
      var scafFloor = downP * h.layers;
      for (var si = 0; si < h.layers; si++) {
        var on = (si < scafTop - 0.02) && (si >= scafFloor - 0.02);
        if (h.scafGroups[si].g.visible !== on) h.scafGroups[si].g.visible = on;
      }
    }

    if (h.crane && h.crane.group.visible) {
      h.crane.group.rotation.y = Math.sin(clamp01((p - T.craneStart) / 0.62) * PI * 1.6) * 0.95;
      var hkP = clamp01((p - T.hookStart) / (T.hookEnd - T.hookStart));
      h.crane.hook.position.y = h.crane.jibY - 0.05 - Math.sin(hkP * PI) * 0.78;
    }

    if (h.dusts) {
      var dustOn = p > 0.18 && p < 0.94;
      var dustAmt = dustOn ? (0.55 + 0.45 * Math.sin(worldT * 1.6)) : 0;
      for (var di = 0; di < h.dusts.length; di++) {
        var dd = h.dusts[di];
        if (dd.points.visible !== dustOn) dd.points.visible = dustOn;
        if (dustOn) {
          dd.mat.uniforms.uTime.value = worldT;
          dd.mat.uniforms.uOpacity.value = 0.34 + dustAmt * 0.30;
        }
      }
    }

    if (h.lampMesh) {
      var lampOn = p >= T.fenceStart + T.fenceSpan * 0.6 && p < T.scafDownEnd;
      if (h.lampMesh.visible !== lampOn) h.lampMesh.visible = lampOn;
      if (lampOn) h.lampMesh.material.emissiveIntensity = 0.6 + (0.5 + 0.5 * Math.sin(worldT * 8)) * 1.9;
    }

    if (p >= 1) inst.done = true;
  }

  /* =====================================================================================
   * 调度
   * ==================================================================================== */
  var live = [], queue = [], sceneRef = null, enabled = true;

  function disposeInstance(inst) {
    if (!inst) return;
    if (inst.root && inst.root.parent) inst.root.parent.remove(inst.root);
    var h = inst.h;
    if (!h) return;
    var arrs = h.fenceGroups.concat(h.floorGroups, h.scafGroups);
    arrs.forEach(function (x) {
      Object.keys(x.b).forEach(function (k) { if (x.b[k] && x.b[k].dispose) x.b[k].dispose(); });
    });
    if (h.crane && h.crane.batches) {
      h.crane.batches.forEach(function (b) { if (b && b.dispose) b.dispose(); });
    }
    var bb = h.batches;
    Object.keys(bb).forEach(function (k) {
      var v = bb[k];
      if (!v) return;
      if (typeof v.dispose === 'function') v.dispose();
      else Object.keys(v).forEach(function (kk) { if (v[kk] && v[kk].dispose) v[kk].dispose(); });
    });
    /* 完整释放粒子 BufferGeometry 与 ShaderMaterial（此前泄漏 3 geo + 3 shader/次） */
    if (h.dusts) {
      for (var i = 0; i < h.dusts.length; i++) {
        var d = h.dusts[i];
        try { if (d.geo) d.geo.dispose(); } catch (e) { /* ignore */ }
        try { if (d.mat) d.mat.dispose(); } catch (e) { /* ignore */ }
      }
      h.dusts.length = 0;
    }
  }

  function attach(inst) {
    if (!sceneRef) return;
    sceneRef.add(inst.root);
    live.push(inst);
    if (inst.opts.onStart) { try { inst.opts.onStart(); } catch (e) { /* ignore */ } }
  }

  function play(opts) {
    if (!enabled || !sceneRef) return null;
    opts = opts || {};
    var i;
    /* 同格重播/连续升级：同时清理 live 与 queue 中的旧动画（避免排队残影与双重回调） */
    if (opts.tileIdx != null) {
      for (i = live.length - 1; i >= 0; i--) {
        if (live[i].opts.tileIdx === opts.tileIdx) { disposeInstance(live[i]); live.splice(i, 1); }
      }
      for (i = queue.length - 1; i >= 0; i--) {
        if (queue[i].opts.tileIdx === opts.tileIdx) { disposeInstance(queue[i]); queue.splice(i, 1); }
      }
    }
    var inst = createInstance(opts);
    inst.opts = opts;
    if (live.length >= CFG.maxConcurrent) { queue.push(inst); return inst; }
    attach(inst);
    return inst;
  }

  function tick(dt) {
    if (!enabled) return;
    worldT += dt;
    for (var i = live.length - 1; i >= 0; i--) {
      var inst = live[i];
      try { tickInstance(inst, dt); }
      catch (e) {
        inst.done = true;
        try { window.__errs && window.__errs.push('buildAnim tick: ' + (e && e.message)); } catch (_) { }
        try { console.warn('[buildAnim3d] tick 异常，动画已终止', e); } catch (_) { }
      }
      if (inst.done) {
        if (inst.opts.onDone) { try { inst.opts.onDone(); } catch (e) { /* ignore */ } }
        disposeInstance(inst);
        live.splice(i, 1);
        if (queue.length) attach(queue.shift());
      }
    }
  }

  function cancelAll() {
    live.forEach(disposeInstance);
    queue.forEach(disposeInstance);
    live.length = 0;
    queue.length = 0;
  }
  function stats() { return { live: live.length, queued: queue.length, enabled: enabled }; }
  function setScene(s) { sceneRef = s; }
  function setEnabled(v) { enabled = !!v; if (!enabled) cancelAll(); }
  function isEnabled() { return enabled; }

  window.BuildAnim3D = {
    play: play, tick: tick, cancelAll: cancelAll,
    setScene: setScene, setEnabled: setEnabled, isEnabled: isEnabled,
    stats: stats, CFG: CFG
  };

  try {
    if (new URLSearchParams(location.search).get('anim') === '0') enabled = false;
  } catch (e) { /* ignore */ }
})();
