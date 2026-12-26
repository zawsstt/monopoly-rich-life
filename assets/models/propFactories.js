// Procedural prop factories — lazy-initialized fallback props
// Each function returns a THREE.Group ready to add to scene
(function () {
'use strict';

window.PropFactories = {};

function makeHelpers() {
  function M(c, r, m) { return new THREE.MeshStandardMaterial({ color: c, roughness: r || 0.6, metalness: m || 0 }); }
  function bx(sx, sy, sz, m, x, y, z, rx, ry, rz) {
    var g = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), m);
    g.position.set(x || 0, y || 0, z || 0);
    if (rx) g.rotation.x = rx;
    if (ry) g.rotation.y = ry;
    if (rz) g.rotation.z = rz;
    g.castShadow = true;
    return g;
  }
  function cyl(rt, rb, h, m, x, y, z, seg) {
    var g = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg || 14), m);
    g.position.set(x || 0, y || 0, z || 0);
    g.castShadow = true;
    return g;
  }
  function sp(r, m, x, y, z) {
    var g = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), m);
    g.position.set(x || 0, y || 0, z || 0);
    g.castShadow = true;
    return g;
  }
  return { M: M, bx: bx, cyl: cyl, sp: sp };
}

function lazyProp(name, buildFn) {
  window.PropFactories[name] = function () {
    return buildFn(makeHelpers());
  };
}

lazyProp('police', function (h) {
  var P = { body: '#f0f0f0', accent: '#27415e', light1: '#ff2d3c', light2: '#3c78ff', wheel: '#222828' };
  var g = new THREE.Group();
  var accentMat = h.M(P.accent, 0.45);
  var wheelMat = h.M(P.wheel, 0.4);
  g.add(h.bx(1.4, 0.32, 0.68, h.M(P.body, 0.35), 0, 0.36, 0));
  g.add(h.bx(0.72, 0.26, 0.56, accentMat, -0.06, 0.62, 0));
  g.add(h.bx(1.42, 0.12, 0.7, accentMat, 0, 0.44, 0));
  [[-0.46, 0.34], [0.46, 0.34], [-0.46, -0.34], [0.46, -0.34]].forEach(function (wpos) {
    var w = h.cyl(0.14, 0.14, 0.1, wheelMat, wpos[0], 0.14, wpos[1], 12);
    w.rotation.x = Math.PI / 2;
    g.add(w);
  });
  var lbR = h.bx(0.16, 0.1, 0.22, h.M(P.light1, 0.2, 0.8), -0.1, 0.78, 0);
  var lbB = h.bx(0.16, 0.1, 0.22, h.M(P.light2, 0.2, 0.8), 0.1, 0.78, 0);
  g.add(lbR); g.userData.lbR = lbR;
  g.add(lbB); g.userData.lbB = lbB;
  g.add(h.bx(0.5, 0.02, 0.5, h.M('#d8a04a', 0.3, 0.5), 0, 0.57, 0));
  return g;
});

lazyProp('jet', function (h) {
  var P = { body: '#f5f5f5', accent: '#3d7bff' };
  var g = new THREE.Group();
  var accentMat = h.M(P.accent, 0.35);
  var fus = h.cyl(0.18, 0.12, 1.5, h.M(P.body, 0.3), 0, 0.5, 0.2, 14);
  fus.rotation.x = Math.PI / 2;
  g.add(fus);
  g.add(h.bx(1.4, 0.05, 0.35, accentMat, 0, 0.5, 0.1));
  g.add(h.bx(0.5, 0.04, 0.24, accentMat, 0, 0.68, -0.55));
  g.add(h.bx(0.04, 0.3, 0.24, accentMat, 0, 0.72, -0.55));
  return g;
});

lazyProp('taxi', function (h) {
  var P = { body: '#ffd23c', accent: '#222828', sign: '#ff8800', wheel: '#222828' };
  var g = new THREE.Group();
  var accentMat = h.M(P.accent, 0.45);
  g.add(h.bx(1.4, 0.32, 0.68, h.M(P.body, 0.35), 0, 0.36, 0));
  g.add(h.bx(0.72, 0.26, 0.56, accentMat, -0.06, 0.62, 0));
  g.add(h.bx(1.42, 0.12, 0.7, accentMat, 0, 0.44, 0));
  [[-0.46, 0.34], [0.46, 0.34], [-0.46, -0.34], [0.46, -0.34]].forEach(function (wpos) {
    var w = h.cyl(0.14, 0.14, 0.1, accentMat, wpos[0], 0.14, wpos[1], 12);
    w.rotation.x = Math.PI / 2;
    g.add(w);
  });
  g.add(h.bx(0.24, 0.12, 0.3, h.M(P.sign, 0.4), 0, 0.7, 0));
  return g;
});

lazyProp('dice', function (h) {
  var g = new THREE.Group();
  g.add(h.bx(0.42, 0.42, 0.42, h.M('#f8f5ec', 0.3), 0, 0, 0));
  return g;
});

lazyProp('roadblock', function (h) {
  var g = new THREE.Group();
  var baseMat = h.M('#555555', 0.5);
  g.add(h.bx(0.8, 0.4, 0.06, h.M('#ff8800', 0.4), 0, 0.4, 0));
  g.add(h.bx(0.82, 0.08, 0.08, h.M('#ffffff', 0.5), 0, 0.42, 0));
  g.add(h.bx(0.08, 0.28, 0.08, baseMat, -0.3, 0.14, 0));
  g.add(h.bx(0.08, 0.28, 0.08, baseMat, 0.3, 0.14, 0));
  return g;
});

lazyProp('fountain', function (h) {
  var g = new THREE.Group();
  var waterMat = h.M('#54b8e8', 0.15);
  g.add(h.cyl(0.5, 0.6, 0.2, h.M('#9fb6c4', 0.4), 0, 0.1, 0, 20));
  g.add(h.cyl(0.4, 0.4, 0.08, waterMat, 0, 0.22, 0, 20));
  g.add(h.cyl(0.08, 0.12, 0.35, h.M('#8fa3ad', 0.5), 0, 0.4, 0, 10));
  g.add(h.sp(0.1, waterMat, 0, 0.6, 0));
  return g;
});

lazyProp('amulet', function (h) {
  var g = new THREE.Group();
  g.add(h.bx(0.3, 0.3, 0.15, h.M('#d8a04a', 0.4, 0.4), 0, 0.2, 0));
  return g;
});

lazyProp('demolition', function (h) {
  var g = new THREE.Group();
  g.add(h.bx(0.3, 0.3, 0.15, h.M('#ff8800', 0.4), 0, 0.2, 0));
  return g;
});

lazyProp('equalizer', function (h) {
  var g = new THREE.Group();
  g.add(h.bx(0.3, 0.3, 0.15, h.M('#d8a04a', 0.4, 0.4), 0, 0.2, 0));
  return g;
});

lazyProp('remote', function (h) {
  var g = new THREE.Group();
  g.add(h.bx(0.3, 0.3, 0.15, h.M('#4a4a58', 0.4), 0, 0.2, 0));
  return g;
});
})();
