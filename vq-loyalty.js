// v_Q クーポン・ポイント — ストアと管理画面で共用（window.VQLoyalty）
// ポイント：商品代金（クーポン・ポイント利用後、送料除く）100円につき1pt／ログイン1回につき1pt（24時間に1回まで）
//          各ポイントは付与日から6ヶ月で失効。1pt＝1円で次回以降のお買い物に利用可。期限の近いポイントから先に使う。
//          購入ポイントは「発送」時に付与。キャンセル時は利用ポイントを戻し、返金時は付与ポイントも取り消す。
// クーポン：対象商品（targets）を指定すると、その商品の代金だけに割引をかける。type 'free' は対象商品を value 本無料＋送料無料。
// クーポン：有効期限（その日の23:59まで）・停止・1会員1回までを判定。割引は商品代金に対して（送料には効かない）。
// 保存先：Firebase にログイン中は Firestore（pointAccounts / coupons、vq-firebase.js 経由）、それ以外（デモ）はブラウザ内。
(function () {
  if (window.VQLoyalty) return; // ストアと管理画面の両方で読み込まれても1つだけ使う
  var PT_KEY = 'vq_points_v1', CP_KEY = 'vq_coupons_v1';
  var RATE = 100, MONTHS = 6, LOGIN_GAP = 24 * 60 * 60 * 1000, DAY = 24 * 60 * 60 * 1000;
  var subs = [];

  function F() { return window.VQFire; }
  function prod() { return !!window.VQ_PROD || /github\.io$/.test(location.hostname); }
  function live() { return !!(F() && F().user); }
  function enabled() { return !prod() || !!(F() && F().loyaltyReady); }
  function get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function put(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function emit() { subs.forEach(function (cb) { try { cb(); } catch (e) {} }); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function warn(e) { console.warn('[VQLoyalty]', (e && (e.code || e.message)) || e); }

  // 付与日から6ヶ月後の同じ日の終わりまで有効（月末は繰り上げない：8/31 → 2/28）
  function expiryOf(at) {
    var d = new Date(at), day = d.getDate();
    var e = new Date(d.getFullYear(), d.getMonth() + MONTHS, 1, 23, 59, 59, 999);
    var last = new Date(e.getFullYear(), e.getMonth() + 1, 0).getDate();
    e.setDate(Math.min(day, last));
    return e.getTime();
  }
  function jp(ms) { var d = new Date(ms); return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日'; }
  function ymd(ms) { var d = new Date(ms); return d.getFullYear() + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0'); }
  function ms(t) { return t && t.toMillis ? t.toMillis() : typeof t === 'number' ? t : Date.now(); }

  // ───────── 本番（Firestore）のキャッシュ ─────────
  var lv = { uid: null, acct: null, loaded: false, ready: null, unsub: null, couponList: [], unC: null, cp: {}, expiring: {} };
  function detach() { if (lv.unsub) lv.unsub(); if (lv.unC) lv.unC(); lv = { uid: null, acct: null, loaded: false, ready: null, unsub: null, couponList: [], unC: null, cp: {}, expiring: {} }; }
  function attach() {
    detach();
    var f = F(), u = f && f.user; if (!u || !f.loyaltyReady) { emit(); return; }
    if (u.role === 'admin') {
      lv.unC = f.subscribeCoupons(function (l) { lv.couponList = l; emit(); }, warn);
    } else {
      var done; lv.uid = u.uid; lv.acct = { lastLoginBonusAt: 0, loginCount: 0, entries: [] };
      lv.ready = new Promise(function (r) { done = r; });
      lv.unsub = f.subscribePoints(u.uid, function (list) {
        lv.acct.entries = list.map(function (e) { return Object.assign({}, e, { at: ms(e.at), expiresAt: e.expiresAt ? ms(e.expiresAt) : 0 }); });
        lv.loaded = true; done(); liveSweep(); emit();
      }, function (a) { lv.acct.lastLoginBonusAt = a && a.lastLoginBonusAt ? ms(a.lastLoginBonusAt) : 0; lv.acct.loginCount = (a && a.loginCount) || 0; emit(); }, function (e) { warn(e); done(); });
    }
    emit();
  }
  window.addEventListener('vqfire-auth', attach);
  if (F() && F().user) attach();

  // 期限切れの残りを「失効」として記録する（本人のログイン中に行う）
  function liveSweep() {
    var now = Date.now(), list = lv.acct.entries.filter(function (e) { return e.remaining > 0 && e.expiresAt && e.expiresAt < now && !lv.expiring[e.id]; });
    if (!list.length) return;
    list.forEach(function (e) { lv.expiring[e.id] = true; });
    F().expirePoints(lv.uid, list.map(function (e) { return { id: e.id, remaining: e.remaining, expiresAt: e.expiresAt }; })).catch(warn);
  }

  // ───────── ポイント（デモ：ブラウザ内） ─────────
  function seedPoints() {
    var now = Date.now(), m = 'VQ-0001842';
    var lot = function (type, amount, daysAgo, note, orderNo) { var at = now - daysAgo * DAY;
      return { id: uid(), type: type, amount: amount, remaining: amount, at: at, expiresAt: expiryOf(at), note: note, orderNo: orderNo || '' }; };
    var on = function (y, mo, d) { return new Date(y, mo - 1, d, 12).getTime(); };
    var fixed = function (amount, at, orderNo) { return { id: uid(), type: 'purchase', amount: amount, remaining: amount, at: at, expiresAt: expiryOf(at), note: '購入ポイント', orderNo: orderNo }; };
    var a = fixed(99, on(2026, 7, 6), 'VQ-260705-0098');
    var b = fixed(178, on(2026, 8, 22), 'VQ-260821-0143');
    var c = fixed(99, on(2026, 9, 14), 'VQ-260912-0187');
    var used = { id: uid(), type: 'use', amount: -60, at: on(2026, 9, 12), note: 'お買い物で利用', orderNo: '', from: [{ id: a.id, n: 60 }] };
    a.remaining -= 60;
    var logins = [9, 6, 4, 2, 1].map(function (d) { return lot('login', 1, d, 'ログインボーナス'); });
    var db = {}; db[m] = { lastLoginBonusAt: now - 1 * DAY, entries: [a, b, c, used].concat(logins) };
    put(PT_KEY, db); return db;
  }
  function loadPts() { var v = get(PT_KEY); return v && typeof v === 'object' ? v : seedPoints(); }
  function acct(db, m) { return db[m] || (db[m] = { lastLoginBonusAt: 0, entries: [] }); }
  function sweep(db, m, now) {
    var a = acct(db, m), changed = false;
    a.entries.forEach(function (e) {
      if (e.amount > 0 && e.remaining > 0 && e.expiresAt < now) {
        a.entries.push({ id: uid(), type: 'expire', amount: -e.remaining, at: e.expiresAt, note: '有効期限切れ', lot: e.id });
        e.remaining = 0; changed = true;
      }
    });
    return changed;
  }
  function withAcct(m, fn) {
    var db = loadPts(), now = Date.now(); sweep(db, m, now);
    var r = fn(acct(db, m), now); put(PT_KEY, db); emit(); return r;
  }
  // 読み取り用：本番は本人のキャッシュだけ（他の会員の残高は分からないので null）
  function view(m) {
    if (!m) return null;
    if (live()) return m === lv.uid ? lv.acct : null;
    var db = loadPts(); if (sweep(db, m, Date.now())) put(PT_KEY, db); return acct(db, m);
  }
  function lots(a, now) {
    return a.entries.filter(function (e) { return e.amount > 0 && e.remaining > 0 && e.expiresAt >= now; })
      .sort(function (x, y) { return x.expiresAt - y.expiresAt; });
  }
  function pick(a, n, now) { // 期限の近い順に n pt 分を選ぶ
    var left = n, from = [];
    lots(a, now).forEach(function (e) { if (!left) return; var k = Math.min(left, e.remaining); left -= k; from.push({ id: e.id, n: k, rest: e.remaining - k }); });
    return left ? null : from;
  }

  var Points = {
    RATE: RATE, MONTHS: MONTHS,
    earnFor: function (base) { return Math.max(0, Math.floor((Number(base) || 0) / RATE)); },
    known: function (m) { return !!view(m); },
    balance: function (m) { var a = view(m), now = Date.now(); return a ? lots(a, now).reduce(function (n, e) { return n + e.remaining; }, 0) : 0; },
    nextExpiry: function (m) {
      var a = view(m), now = Date.now(); if (!a) return null; var ls = lots(a, now); if (!ls.length) return null;
      var d = ymd(ls[0].expiresAt), n = ls.filter(function (e) { return ymd(e.expiresAt) === d; }).reduce(function (s, e) { return s + e.remaining; }, 0);
      return { amount: n, date: jp(ls[0].expiresAt), days: Math.ceil((ls[0].expiresAt - now) / DAY) };
    },
    history: function (m) {
      var a = view(m); if (!a) return [];
      return a.entries.slice().sort(function (x, y) { return y.at - x.at; }).map(function (e) {
        return { id: e.id, type: e.type, amount: e.amount, note: e.note, orderNo: e.orderNo || '', date: jp(e.at),
          until: e.expiresAt && e.remaining > 0 ? jp(e.expiresAt) + 'まで' : '' };
      });
    },
    // ログイン1回につき1pt。前回の付与から24時間たっていなければ 0（Promise で返す）
    loginBonus: function (m) {
      if (!m || !enabled()) return Promise.resolve(0);
      if (live()) {
        if (m !== lv.uid || !lv.ready) return Promise.resolve(0);
        return lv.ready.then(function () { return F().loginBonus(m, expiryOf(Date.now())); }).catch(function (e) { warn(e); return 0; });
      }
      return Promise.resolve(withAcct(m, function (a, now) {
        if (a.lastLoginBonusAt && now - a.lastLoginBonusAt < LOGIN_GAP) return 0;
        a.lastLoginBonusAt = now;
        a.entries.push({ id: uid(), type: 'login', amount: 1, remaining: 1, at: now, expiresAt: expiryOf(now), note: 'ログインボーナス' });
        return 1;
      }));
    },
    // 注文時に使う。期限の近いポイントから順に減らす
    use: function (m, n, orderNo) {
      n = Math.floor(Number(n) || 0); if (!m || n <= 0) return true;
      if (live()) {
        if (m !== lv.uid) return false;
        var from = pick(lv.acct, n, Date.now()); if (!from) return false;
        F().usePoints(m, from, n, orderNo).catch(warn);
        return true;
      }
      return withAcct(m, function (a, now) {
        var fr = pick(a, n, now); if (!fr) return false;
        fr.forEach(function (f) { a.entries.forEach(function (e) { if (e.id === f.id) e.remaining = f.rest; }); });
        a.entries.push({ id: uid(), type: 'use', amount: -n, at: now, note: 'お買い物で利用', orderNo: orderNo, from: fr.map(function (f) { return { id: f.id, n: f.n }; }) });
        return true;
      });
    },
    // キャンセル・返金時に、その注文で使ったポイントを戻す（元の有効期限のまま。期限切れの分は戻らない）
    giveBack: function (m, orderNo) {
      if (!m) return 0;
      if (live()) { F().returnPoints(m, orderNo).catch(warn); return 0; }
      return withAcct(m, function (a, now) {
        var u = a.entries.filter(function (e) { return e.type === 'use' && e.orderNo === orderNo && !e.returned; })[0]; if (!u) return 0;
        var back = 0;
        (u.from || []).forEach(function (f) { var l = a.entries.filter(function (e) { return e.id === f.id; })[0];
          if (l && l.expiresAt >= now) { l.remaining += f.n; back += f.n; } });
        u.returned = true;
        if (back) a.entries.push({ id: uid(), type: 'return', amount: back, at: now, note: '利用ポイントの返却（注文キャンセル・返金）', orderNo: orderNo });
        return back;
      });
    },
    // 発送時に購入ポイントを付与（同じ注文には1回だけ）
    grantPurchase: function (m, orderNo, n) {
      n = Math.floor(Number(n) || 0); if (!m || n <= 0) return 0;
      if (live()) { F().grantPoints(m, orderNo, n, expiryOf(Date.now())).catch(warn); return 0; }
      return withAcct(m, function (a, now) {
        if (a.entries.some(function (e) { return e.type === 'purchase' && e.orderNo === orderNo; })) return 0;
        a.entries.push({ id: uid(), type: 'purchase', amount: n, remaining: n, at: now, expiresAt: expiryOf(now), note: '購入ポイント', orderNo: orderNo });
        return n;
      });
    },
    // 返金時に購入ポイントを取り消す（すでに使われた分は取り消せない）
    revokePurchase: function (m, orderNo) {
      if (!m) return 0;
      if (live()) { F().revokePoints(m, orderNo).catch(warn); return 0; }
      return withAcct(m, function (a) {
        var g = a.entries.filter(function (e) { return e.type === 'purchase' && e.orderNo === orderNo && !e.revoked; })[0]; if (!g) return 0;
        var k = g.remaining; g.remaining = 0; g.revoked = true;
        if (k) a.entries.push({ id: uid(), type: 'revoke', amount: -k, at: Date.now(), note: '購入ポイントの取り消し（返金）', orderNo: orderNo });
        return k;
      });
    },
    granted: function (m, orderNo) {
      var a = view(m); return !!a && a.entries.some(function (e) { return e.type === 'purchase' && e.orderNo === orderNo; });
    },
    reset: function () { localStorage.removeItem(PT_KEY); seedPoints(); emit(); }
  };

  // ───────── クーポン ─────────
  var SEED_COUPONS = [
    { code: 'WELCOME1000', type: 'yen', value: 1000, until: '2026-12-31', perMember: true, active: true, uses: 128, usedBy: [] },
    { code: 'WINTER10', type: 'pct', value: 10, until: '2027-01-31', perMember: true, active: true, uses: 12, usedBy: [] },
    { code: 'SUMMER15', type: 'pct', value: 15, until: '2026-08-31', perMember: true, active: true, uses: 211, usedBy: [] },
    { code: 'LOT26G', type: 'pct', value: 5, until: '2026-09-30', perMember: false, active: false, uses: 17, usedBy: [] }
  ];
  function loadCps() { var v = get(CP_KEY); if (Array.isArray(v)) return v; put(CP_KEY, SEED_COUPONS); return SEED_COUPONS.slice(); }
  function saveCps(l) { put(CP_KEY, l); emit(); }
  function endOf(until) { if (!until) return Infinity; var p = String(until).split(/[-\/]/).map(Number); return new Date(p[0], p[1] - 1, p[2], 23, 59, 59, 999).getTime(); }
  // 全角英数字・全角や長音のハイフン・空白も受け付ける（例：ｉｇｄｒ－３ｚａｔａ → IGDR-3ZATA）
  function norm(code) {
    var s = String(code || ''); try { s = s.normalize('NFKC'); } catch (e) {}
    return s.replace(/[\u2010-\u2015\u2212\u30fc\uff70]/g, '-').replace(/\s+/g, '').toUpperCase();
  }
  // 対象商品（targets：商品IDの配列。空なら全商品）
  function targetsOf(c) { return Array.isArray(c.targets) ? c.targets.filter(Boolean) : []; }
  function hits(c, lines) { var t = targetsOf(c); return (lines || []).filter(function (l) { return !t.length || t.indexOf(l.id) >= 0; }); }
  // base = 商品代金（送料除く）。lines = [{id, price, qty}] があれば対象商品の分だけに割引をかける
  function discountOf(c, base, lines) {
    base = Math.max(0, Number(base) || 0);
    var t = targetsOf(c), h = lines ? hits(c, lines) : null;
    var tb = t.length && h ? h.reduce(function (a, l) { return a + (Number(l.price) || 0) * (Number(l.qty) || 0); }, 0) : base;
    tb = Math.min(base, tb);
    if (c.type === 'free') {
      // 対象商品のうち安いものから value 本分を無料にする
      var units = [], n = Math.max(1, Number(c.value) || 1);
      (h || []).forEach(function (l) { for (var i = 0; i < (Number(l.qty) || 0) && i < n; i++) units.push(Number(l.price) || 0); });
      units.sort(function (a, b) { return a - b; });
      return Math.min(tb, units.slice(0, n).reduce(function (a, x) { return a + x; }, 0));
    }
    return Math.min(tb, c.type === 'pct' ? Math.floor(tb * c.value / 100) : Number(c.value) || 0);
  }

  var Coupons = {
    list: function () { return live() ? lv.couponList : loadCps(); },
    label: function (c) {
      var t = (Array.isArray(c.targetNames) && c.targetNames.length ? c.targetNames.join('・') : targetsOf(c).length ? '対象商品' : '');
      if (c.type === 'free') return (t || '対象商品') + ' ' + c.value + '本無料・送料無料';
      return (t ? t + ' ' : '') + (c.type === 'pct' ? c.value + '%OFF' : '¥' + Number(c.value).toLocaleString('ja-JP') + ' OFF');
    },
    targets: targetsOf,
    norm: norm,
    untilLabel: function (c) { return c.until ? String(c.until).replace(/-/g, '/') + ' まで' : '期限なし'; },
    status: function (c) { if (!c.active) return 'stopped'; if (endOf(c.until) < Date.now()) return 'expired'; return 'active'; },
    // 発行。エラー文（成功なら ''）を Promise で返す
    add: function (c) {
      var code = norm(c.code), value = Math.floor(Number(String(c.value).replace(/[^0-9.]/g, '')) || 0);
      if (!/^[A-Z0-9_-]{3,20}$/.test(code)) return Promise.resolve('コードは半角英数字3〜20文字で入力してください。');
      if (c.type === 'pct' && (value < 1 || value > 99)) return Promise.resolve('割引率は1〜99％で入力してください。');
      if (c.type === 'yen' && value < 1) return Promise.resolve('割引額を入力してください。');
      if (c.type === 'free' && (value < 1 || value > 99)) return Promise.resolve('無料にする本数は1〜99本で入力してください。');
      var targets = (Array.isArray(c.targets) ? c.targets : []).filter(Boolean);
      if (c.type === 'free' && !targets.length) return Promise.resolve('「1本無料」は対象商品を選んでください。');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(c.until || '')) return Promise.resolve('有効期限を選んでください。');
      if (endOf(c.until) < Date.now()) return Promise.resolve('有効期限が過去の日付になっています。');
      if (Coupons.list().some(function (x) { return x.code === code; })) return Promise.resolve('このコードはすでにあります。');
      var rec = { code: code, type: c.type, value: value, until: c.until, perMember: c.perMember !== false, active: true, uses: 0,
        targets: targets, targetNames: (Array.isArray(c.targetNames) ? c.targetNames : []).slice(0, targets.length) };
      if (live()) return F().saveCoupon(code, rec, endOf(c.until)).then(function () { return ''; }, function (e) { warn(e); return '発行できませんでした（' + ((e && e.code) || 'error') + '）'; });
      saveCps([Object.assign({ usedBy: [], createdAt: Date.now() }, rec)].concat(loadCps()));
      return Promise.resolve('');
    },
    update: function (code, patch) {
      if (live()) { F().updateCoupon(code, patch).catch(warn); return; }
      saveCps(loadCps().map(function (x) { return x.code === code ? Object.assign({}, x, patch) : x; }));
    },
    // 注文画面で使う前に、コードの情報を読み込む（本番のみ通信する）
    load: function (code, m) {
      code = norm(code); if (!live() || !code) return Promise.resolve();
      return Promise.all([F().getCoupon(code), m ? F().getRedemption(code, m) : Promise.resolve(false)])
        .then(function (r) { lv.cp[code] = { c: r[0], used: !!r[1] }; emit(); });
    },
    // base = 商品代金（送料除く）
    check: function (code, m, base, lines) {
      code = norm(code); if (!code) return { ok: false, error: 'クーポンコードを入力してください。' };
      var c, used;
      if (live()) { var hit = lv.cp[code]; if (!hit) return { ok: false, error: 'クーポンを確認しています…' }; c = hit.c; used = hit.used; }
      else { c = loadCps().filter(function (x) { return x.code === code; })[0]; used = !!(c && m && (c.usedBy || []).indexOf(m) >= 0); }
      if (!c) return { ok: false, error: 'このクーポンコードは使えません。' };
      var st = Coupons.status(c);
      if (st === 'expired') return { ok: false, error: 'このクーポンは有効期限（' + String(c.until).replace(/-/g, '/') + '）を過ぎています。' };
      if (st === 'stopped') return { ok: false, error: 'このクーポンは現在ご利用いただけません。' };
      if (c.perMember && used) return { ok: false, error: 'このクーポンはすでにご利用済みです（お一人様1回まで）。' };
      if (targetsOf(c).length && lines && !hits(c, lines).length) return { ok: false, error: 'このクーポンの対象商品（' + ((c.targetNames || []).join('・') || '指定の商品') + '）がカートに入っていません。' };
      return { ok: true, coupon: c, code: c.code, label: Coupons.label(c), until: Coupons.untilLabel(c), discount: discountOf(c, base, lines) };
    },
    redeem: function (code, m, orderNo) {
      if (live()) { var hit = lv.cp[code]; if (hit) hit.used = true;
        F().redeemCoupon(code, m, orderNo, !!(hit && hit.c && hit.c.perMember)).catch(warn); return; }
      saveCps(loadCps().map(function (x) { return x.code === code ? Object.assign({}, x, { uses: (x.uses || 0) + 1, usedBy: (x.usedBy || []).concat(m ? [m] : []) }) : x; }));
    },
    release: function (code, m, orderNo) {
      if (live()) { F().releaseCoupon(code, m, orderNo).catch(warn); return; }
      saveCps(loadCps().map(function (x) { if (x.code !== code) return x;
        var ub = (x.usedBy || []).slice(), i = ub.indexOf(m); if (i >= 0) ub.splice(i, 1);
        return Object.assign({}, x, { uses: Math.max(0, (x.uses || 0) - 1), usedBy: ub }); }));
    },
    reset: function () { put(CP_KEY, SEED_COUPONS); emit(); }
  };

  // 注文の金額計算（ストアの注文画面と同じ式）
  function calc(sub, coupon, wantPts, have, ship) {
    var cd = coupon && coupon.ok ? Math.min(sub, coupon.discount) : 0;
    var maxPts = Math.max(0, Math.min(have || 0, sub - cd));
    var pts = Math.max(0, Math.min(maxPts, Math.floor(Number(wantPts) || 0)));
    var goods = sub - cd - pts;
    // 「◯本無料」クーポンのときだけ送料も無料
    var freeShip = !!(coupon && coupon.ok && coupon.coupon && coupon.coupon.type === 'free');
    if (freeShip) ship = 0;
    return { sub: sub, couponDiscount: cd, maxPts: maxPts, pointsUsed: pts, ship: ship, freeShip: freeShip, total: goods + ship, earn: Points.earnFor(goods) };
  }

  // 注文ステータスが変わったときの処理（vq-orders.js から呼ばれる）
  function onOrderChange(o, patch) {
    if (!enabled() || !o || !o.memberId) return;
    if (patch.shipStatus === 'shipped' && o.shipStatus !== 'shipped' && o.payStatus !== 'refunded') Points.grantPurchase(o.memberId, o.no, o.pointsEarn || 0);
    if (patch.payStatus === 'cancelled' || patch.payStatus === 'expired') {
      if (o.pointsUsed) Points.giveBack(o.memberId, o.no);
      if (o.couponCode) Coupons.release(o.couponCode, o.memberId, o.no);
    }
    if (patch.payStatus === 'refunded') { if (o.pointsUsed) Points.giveBack(o.memberId, o.no); if (o.pointsEarn) Points.revokePurchase(o.memberId, o.no); }
  }

  window.VQLoyalty = { enabled: enabled, isLive: live, points: Points, coupons: Coupons, calc: calc, onOrderChange: onOrderChange,
    subscribe: function (cb) { subs.push(cb);
      var h = function (e) { if (e.key === PT_KEY || e.key === CP_KEY) cb(); }; window.addEventListener('storage', h);
      return function () { subs = subs.filter(function (x) { return x !== cb; }); window.removeEventListener('storage', h); }; },
    reset: function () { Points.reset(); Coupons.reset(); } };
})();
