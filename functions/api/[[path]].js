// KAMBERG WMS v8 — API (Cloudflare Pages Functions + D1, binding: DB)
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const ADMIN = new Set(['product.save', 'product.import', 'receipt.save', 'receipt.del', 'receipt.reopen', 'wipe', 'loc.gen', 'loc.del', 'order.save', 'order.del', 'order.reopen', 'wh.save', 'crate.gen', 'crate.release']);
const all = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).all()).results;
const one = async (db, sql, ...p) => (await all(db, sql, ...p))[0];

// Таблиці створюються автоматично — консоль D1 більше не потрібна
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT UNIQUE NOT NULL, name TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE IF NOT EXISTS receipt_lines(id INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id INTEGER NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS pallets(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, status TEXT DEFAULT \'open\', dest TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE IF NOT EXISTS boxes(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, product_id INTEGER NOT NULL, receipt_id INTEGER NOT NULL, qty INTEGER NOT NULL, pallet_code TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE IF NOT EXISTS warehouses(code TEXT PRIMARY KEY, name TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS locations(code TEXT PRIMARY KEY)',
  "CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY AUTOINCREMENT, number TEXT NOT NULL, customer TEXT, status TEXT DEFAULT 'open', note TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP, finished TEXT)",
  'CREATE TABLE IF NOT EXISTS order_lines(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, product_id INTEGER NOT NULL, qty INTEGER NOT NULL, picked INTEGER DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS picks(id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, line_id INTEGER NOT NULL, product_id INTEGER NOT NULL, box_code TEXT, qty INTEGER NOT NULL, loc TEXT, ts TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE IF NOT EXISTS crates(code TEXT PRIMARY KEY, status TEXT DEFAULT \'free\', order_id INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE IF NOT EXISTS moves(id INTEGER PRIMARY KEY AUTOINCREMENT, pallet_code TEXT NOT NULL, wh_code TEXT NOT NULL, ts TEXT DEFAULT CURRENT_TIMESTAMP)',
];
const MIGR = [
  "ALTER TABLE receipts ADD COLUMN status TEXT DEFAULT 'open'",
  'ALTER TABLE receipts ADD COLUMN note TEXT',
  'ALTER TABLE receipts ADD COLUMN finished TEXT',
  'ALTER TABLE pallets ADD COLUMN loc TEXT',
  'ALTER TABLE boxes ADD COLUMN loc TEXT',
  'ALTER TABLE boxes ADD COLUMN picked INTEGER DEFAULT 0',
  'ALTER TABLE picks ADD COLUMN crate TEXT',
  'ALTER TABLE orders ADD COLUMN handed TEXT',
  'ALTER TABLE orders ADD COLUMN places INTEGER',
  'ALTER TABLE orders ADD COLUMN out_loc TEXT',
  'ALTER TABLE orders ADD COLUMN inv_printed INTEGER DEFAULT 0',
  'ALTER TABLE orders ADD COLUMN lbl_printed INTEGER DEFAULT 0',
  'ALTER TABLE order_lines ADD COLUMN checked INTEGER DEFAULT 0',
  'ALTER TABLE order_lines ADD COLUMN chk_qty INTEGER',
];
let ready = false;

// Перевірка приходу: чи зійшлось з накладною
async function check(db, id) {
  const receipt = await one(db, 'SELECT * FROM receipts WHERE id=?', id);
  if (!receipt) throw new Error('Накладну не знайдено');
  const lines = await all(db, `SELECT p.name,p.sku,l.qty expected,
    COALESCE((SELECT SUM(qty) FROM boxes WHERE receipt_id=l.receipt_id AND product_id=l.product_id),0) marked
    FROM receipt_lines l JOIN products p ON p.id=l.product_id WHERE l.receipt_id=?`, id);
  lines.forEach((l) => (l.diff = l.marked - l.expected));
  const loose = await all(db, 'SELECT code FROM boxes WHERE receipt_id=? AND pallet_code IS NULL AND loc IS NULL ORDER BY id LIMIT 30', id);
  const looseN = (await one(db, 'SELECT COUNT(*) c FROM boxes WHERE receipt_id=? AND pallet_code IS NULL AND loc IS NULL', id)).c;
  const openP = (await all(db, `SELECT DISTINCT pl.code FROM boxes b JOIN pallets pl ON pl.code=b.pallet_code
    WHERE b.receipt_id=? AND pl.status='open'`, id)).map((x) => x.code);
  const diffs = lines.filter((l) => l.diff !== 0).length;
  const blocked = !!(looseN || openP.length);
  return { receipt, lines, loose, looseN, openP, diffs, blocked, ok: !diffs && !blocked };
}

async function summary(db, code) {
  const pallet = await one(db, 'SELECT * FROM pallets WHERE code=?', code);
  if (!pallet) throw new Error('Палету не знайдено: ' + code);
  const items = await all(db, `SELECT p.id product_id,p.name,p.sku,SUM(b.qty) qty,COUNT(*) boxes
    FROM boxes b JOIN products p ON p.id=b.product_id WHERE b.pallet_code=? GROUP BY p.id`, code);
  const boxes = await all(db, `SELECT b.code,b.qty,p.name FROM boxes b JOIN products p ON p.id=b.product_id
    WHERE b.pallet_code=? ORDER BY b.id DESC LIMIT 300`, code);
  const tot = { boxes: items.reduce((a, i) => a + i.boxes, 0), qty: items.reduce((a, i) => a + i.qty, 0) };
  return { pallet, items, boxes, tot };
}

// Дефіцит зони збору: потреба відкритих заявок мінус наявність у зоні збору
async function deficits(db) {
  const need = await all(db, `SELECT p.id product_id,p.name,p.sku,SUM(l.qty-l.picked) need,MAX(CASE WHEN o.status='picking' THEN 1 ELSE 0 END) urgent
    FROM order_lines l JOIN orders o ON o.id=l.order_id JOIN products p ON p.id=l.product_id
    WHERE o.status IN ('open','picking') AND l.qty>l.picked GROUP BY p.id`);
  if (!need.length) return [];
  const pk = await all(db, "SELECT product_id,SUM(qty-picked) q FROM boxes WHERE loc LIKE 'K-%' AND qty>picked GROUP BY product_id");
  const st = await all(db, `SELECT b.product_id,SUM(b.qty) q,COUNT(*) n FROM boxes b JOIN pallets pl ON pl.code=b.pallet_code
    WHERE pl.status IN ('stored','closed') GROUP BY b.product_id`);
  return need.map((n) => {
    const a = (pk.find((x) => x.product_id === n.product_id) || {}).q || 0, s = st.find((x) => x.product_id === n.product_id) || {};
    return { ...n, avail: a, deficit: n.need - a, store_qty: s.q || 0, store_boxes: s.n || 0 };
  }).filter((x) => x.deficit > 0).sort((a, b) => b.urgent - a.urgent || b.deficit - a.deficit);
}

// Перенесення коробок у місце зони збору (одне місце — один товар)
async function moveBoxes(db, ids, loc) {
  ids = ids.map(Number).filter(Number.isInteger);
  if (!/^K-\d{2}-\d{2}-\d{2}$/.test(loc || '')) throw new Error('Це не місце зони збору');
  if (!(await one(db, 'SELECT code FROM locations WHERE code=?', loc))) throw new Error('Такого місця немає: ' + loc);
  if (!ids.length) throw new Error('Немає коробок');
  const bx = await all(db, `SELECT id,pallet_code,product_id,qty,picked FROM boxes WHERE id IN (${ids.join(',')})`);
  const prods = [...new Set(bx.map((x) => x.product_id))];
  if (prods.length !== 1) throw new Error('В одне місце — лише один товар');
  if (await one(db, 'SELECT 1 x FROM boxes WHERE loc=? AND qty>picked AND product_id<>? LIMIT 1', loc, prods[0])) throw new Error('Місце ' + loc.slice(2) + ' зайняте іншим товаром');
  await db.prepare(`UPDATE boxes SET pallet_code=NULL,loc=? WHERE id IN (${ids.join(',')})`).bind(loc).run();
  const pals = [...new Set(bx.map((x) => x.pallet_code).filter(Boolean))];
  for (const p of pals) {
    if (!(await one(db, 'SELECT COUNT(*) c FROM boxes WHERE pallet_code=?', p)).c) await db.prepare("UPDATE pallets SET status='emptied',loc=NULL WHERE code=?").bind(p).run();
  }
  return { moved: bx.length, qty: bx.reduce((a, x) => a + x.qty - x.picked, 0) };
}

const H = {
  'product.list': (db) => all(db, 'SELECT * FROM products ORDER BY name'),
  'product.save': async (db, b) => {
    if (!b.sku || !b.name) throw new Error('Потрібні артикул і назва');
    if (b.id) await db.prepare('UPDATE products SET sku=?,name=? WHERE id=?').bind(b.sku.trim(), b.name.trim(), b.id).run();
    else await db.prepare('INSERT INTO products(sku,name) VALUES(?,?)').bind(b.sku.trim(), b.name.trim()).run();
    return { ok: 1 };
  },
  // масовий імпорт: кожен рядок "артикул;назва" (можна копіювати з Excel)
  'product.import': async (db, b) => {
    const rows = String(b.text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const m = l.match(/^([^;\t,]+)[;\t,]\s*(.+)$/);
      return m && [m[1].trim(), m[2].trim()];
    });
    if (!rows.length || rows.includes(null)) throw new Error('Кожен рядок має бути: артикул;назва');
    await db.batch(rows.map((r) => db.prepare('INSERT INTO products(sku,name) VALUES(?,?) ON CONFLICT(sku) DO UPDATE SET name=excluded.name').bind(...r)));
    return { count: rows.length };
  },
  'wh.list': (db) => all(db, 'SELECT * FROM warehouses ORDER BY name'),
  'wh.save': async (db, b) => {
    const c = (b.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!c || !b.name) throw new Error('Потрібні код (латиницею) і назва');
    await db.prepare('INSERT OR REPLACE INTO warehouses(code,name) VALUES(?,?)').bind('W-' + c, b.name.trim()).run();
    return { ok: 1 };
  },
  'receipt.list': (db) => all(db, `SELECT r.*,
    (SELECT COALESCE(SUM(qty),0) FROM receipt_lines WHERE receipt_id=r.id) expected,
    (SELECT COALESCE(SUM(qty),0) FROM boxes WHERE receipt_id=r.id) marked
    FROM receipts r ORDER BY r.id DESC LIMIT 50`),
  'receipt.save': async (db, b) => {
    if (!b.number || !b.lines?.length) throw new Error('Потрібні номер і хоча б один рядок');
    const r = await db.prepare('INSERT INTO receipts(number) VALUES(?)').bind(b.number.trim()).run();
    const id = r.meta.last_row_id;
    await db.batch(b.lines.map((l) => db.prepare('INSERT INTO receipt_lines(receipt_id,product_id,qty) VALUES(?,?,?)').bind(id, l.product_id, l.qty)));
    return { id };
  },
  'receipt.del': async (db, b) => {
    if ((await one(db, 'SELECT COUNT(*) c FROM boxes WHERE receipt_id=?', b.id)).c) throw new Error('По цій накладній вже є коробки — видалити не можна');
    await db.batch([db.prepare('DELETE FROM receipt_lines WHERE receipt_id=?').bind(b.id), db.prepare('DELETE FROM receipts WHERE id=?').bind(b.id)]);
    return { ok: 1 };
  },
  'receipt.get': async (db, b) => ({
    receipt: await one(db, 'SELECT * FROM receipts WHERE id=?', b.id),
    lines: await all(db, `SELECT l.product_id,l.qty expected,p.name,p.sku,
      COALESCE((SELECT SUM(qty) FROM boxes WHERE receipt_id=l.receipt_id AND product_id=l.product_id),0) marked
      FROM receipt_lines l JOIN products p ON p.id=l.product_id WHERE l.receipt_id=?`, b.id),
  }),
  'boxes.list': (db, b) => all(db, `SELECT b.code,b.qty,p.name,p.sku FROM boxes b JOIN products p ON p.id=b.product_id
    WHERE b.receipt_id=? AND b.product_id=? ORDER BY b.id`, b.receipt_id, b.product_id),
  mark: async (db, b) => {
    const per = parseInt(b.per_box);
    if (!per || per < 1) throw new Error('Вкажіть кількість в коробці');
    const l = await one(db, 'SELECT qty FROM receipt_lines WHERE receipt_id=? AND product_id=?', b.receipt_id, b.product_id);
    if (!l) throw new Error('Немає такого рядка в накладній');
    const m = await one(db, 'SELECT COALESCE(SUM(qty),0) s, COALESCE(MAX(id),0) mx FROM boxes WHERE receipt_id=? AND product_id=?', b.receipt_id, b.product_id);
    const rc = await one(db, 'SELECT status FROM receipts WHERE id=?', b.receipt_id);
    if (!rc || (rc.status && rc.status !== 'open')) throw new Error('Прихід завершено — маркування закрите');
    let left = parseInt(b.total) || l.qty - m.s;
    if (left <= 0) throw new Error('Вкажіть, скільки штук маркуємо');
    const st = [], vals = [], pid = parseInt(b.product_id), rid = parseInt(b.receipt_id);
    while (left > 0) { const q = Math.min(per, left); vals.push(`(${pid},${rid},${q})`); left -= q; }
    for (let i = 0; i < vals.length; i += 300) st.push(db.prepare('INSERT INTO boxes(product_id,receipt_id,qty) VALUES ' + vals.slice(i, i + 300).join(',')));
    st.push(db.prepare("UPDATE boxes SET code='B'||printf('%07d',id) WHERE code IS NULL"));
    await db.batch(st);
    return all(db, `SELECT b.code,b.qty,p.name,p.sku FROM boxes b JOIN products p ON p.id=b.product_id
      WHERE b.receipt_id=? AND b.product_id=? AND b.id>? ORDER BY b.id`, b.receipt_id, b.product_id, m.mx);
  },
  'receipt.check': (db, b) => check(db, b.id),
  'receipt.finish': async (db, b) => {
    const c = await check(db, b.id);
    if (c.receipt.status && c.receipt.status !== 'open') throw new Error('Прихід вже завершено');
    if (c.blocked) throw new Error('Спершу приберіть коробки без палети / закрийте палети');
    const note = (b.note || '').trim();
    if (c.diffs && !note) throw new Error('Є розбіжності — напишіть уточнення');
    await db.prepare('UPDATE receipts SET status=?,note=?,finished=CURRENT_TIMESTAMP WHERE id=?').bind(c.diffs ? 'done_diff' : 'done', note || null, b.id).run();
    return c;
  },
  'receipt.reopen': async (db, b) => {
    await db.prepare("UPDATE receipts SET status='open',note=NULL,finished=NULL WHERE id=?").bind(b.id).run();
    return { ok: 1 };
  },
  // Залишки: наш склад (облік і фактично) + склади призначення
  stock: async (db) => ({
    main: await all(db, `SELECT p.name,p.sku,
      COALESCE(SUM(CASE WHEN COALESCE(r.status,'open')<>'open' THEN b.qty END),0) posted,
      COALESCE(SUM(CASE WHEN COALESCE(r.status,'open')='open' THEN b.qty END),0) pending,
      COALESCE(SUM(CASE WHEN pl.status='shipped' THEN b.qty END),0) shipped,
      COALESCE(SUM(b.picked),0) issued
      FROM boxes b JOIN products p ON p.id=b.product_id JOIN receipts r ON r.id=b.receipt_id
      LEFT JOIN pallets pl ON pl.code=b.pallet_code GROUP BY p.id ORDER BY p.name`),
    dest: await all(db, `SELECT w.name wh,p.name,p.sku,SUM(b.qty) qty,COUNT(*) boxes
      FROM boxes b JOIN pallets pl ON pl.code=b.pallet_code AND pl.status='shipped'
      JOIN moves m ON m.pallet_code=pl.code JOIN warehouses w ON w.code=m.wh_code JOIN products p ON p.id=b.product_id
      GROUP BY w.code,p.id ORDER BY w.name,p.name`),
  }),
  'pallet.unship': async (db, b) => {
    await db.batch([db.prepare("UPDATE pallets SET status='closed',dest=NULL WHERE code=? AND status='shipped'").bind(b.pallet),
      db.prepare('DELETE FROM moves WHERE pallet_code=?').bind(b.pallet)]);
    return summary(db, b.pallet);
  },
  wipe: async (db, b) => {
    const t = ['moves', 'boxes', 'pallets', 'receipt_lines', 'receipts', 'picks', 'order_lines', 'orders', ...(b.all ? ['products', 'warehouses', 'locations', 'crates'] : [])];
    await db.batch([...t.map((x) => db.prepare('DELETE FROM ' + x)), db.prepare("UPDATE crates SET status='free',order_id=NULL")]);
    try { await db.prepare('DELETE FROM sqlite_sequence WHERE name IN (' + t.map(() => '?').join(',') + ')').bind(...t).run(); } catch {}
    return { ok: 1 };
  },
  // Прийняти палету на наш склад
  'pallet.store': async (db, b) => {
    const s = await summary(db, b.pallet);
    if (s.pallet.status === 'shipped') throw new Error('Палета вже відправлена');
    if (!s.items.length) throw new Error('Палета порожня');
    await db.prepare("UPDATE pallets SET status='stored' WHERE code=?").bind(b.pallet).run();
    return summary(db, b.pallet);
  },
  'pallet.assign': async (db, b) => {
    const s = await summary(db, b.pallet), st = s.pallet.status;
    if (st === 'open') throw new Error('Спершу закрийте палету');
    if (st === 'shipped') throw new Error('Палета вже відправлена');
    if (!s.items.length) throw new Error('Палета порожня');
    if (!/^L-/.test(b.loc || '')) throw new Error('Це місце зони збору — для палети потрібне місце зберігання');
    if (!(await one(db, 'SELECT code FROM locations WHERE code=?', b.loc))) throw new Error('Такого місця немає: ' + b.loc);
    const occ = await one(db, "SELECT code FROM pallets WHERE loc=? AND status='stored' AND code<>?", b.loc, b.pallet);
    if (occ) throw new Error('Місце ' + b.loc.slice(2) + ' зайняте палетою ' + occ.code);
    await db.prepare("UPDATE pallets SET status='stored',loc=? WHERE code=?").bind(b.loc, b.pallet).run();
    return summary(db, b.pallet);
  },
  'pallet.unplaced': (db) => all(db, `SELECT p.code,p.status,COUNT(b.id) boxes,COALESCE(SUM(b.qty),0) qty,
    (SELECT GROUP_CONCAT(DISTINCT pr.name) FROM boxes bb JOIN products pr ON pr.id=bb.product_id WHERE bb.pallet_code=p.code) names
    FROM pallets p LEFT JOIN boxes b ON b.pallet_code=p.code WHERE p.status IN ('closed','stored') AND p.loc IS NULL
    GROUP BY p.id HAVING boxes>0 ORDER BY p.id`),
  // Місця: L-РЯД-КОМІРКА-ПОЛИЦЯ (зберігання) і K-... (зона збору)
  'loc.gen': async (db, b) => {
    const n = (v) => { v = parseInt(v); if (!(v >= 1 && v <= 99)) throw new Error('Значення від 1 до 99'); return v; };
    const [r1, r2, c1, c2, s1, s2] = [b.r1, b.r2, b.c1, b.c2, b.s1, b.s2].map(n);
    if (r2 < r1 || c2 < c1 || s2 < s1) throw new Error('"До" не може бути меншим за "від"');
    const total = (r2 - r1 + 1) * (c2 - c1 + 1) * (s2 - s1 + 1);
    if (total > 3000) throw new Error('За раз не більше 3000 місць (зараз ' + total + ')');
    const z = ['K', 'V'].includes(b.zone) ? b.zone : 'L', pad = (x) => String(x).padStart(2, '0'), v = [];
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) for (let sh = s1; sh <= s2; sh++) v.push(`('${z}-${pad(r)}-${pad(c)}-${pad(sh)}')`);
    const st = [];
    for (let i = 0; i < v.length; i += 300) st.push(db.prepare('INSERT OR IGNORE INTO locations(code) VALUES ' + v.slice(i, i + 300).join(',')));
    await db.batch(st);
    return { total };
  },
  'loc.list': (db) => all(db, `SELECT l.code,p.code pallet,(SELECT COALESCE(SUM(b.qty-b.picked),0) FROM boxes b WHERE b.loc=l.code) pq,
    (SELECT COUNT(*) FROM orders o WHERE o.out_loc=l.code AND o.status='done') oc
    FROM locations l LEFT JOIN pallets p ON p.loc=l.code AND p.status='stored' ORDER BY l.code`),
  'loc.del': async (db, b) => {
    if (!/^\d{2}$/.test(b.row || '')) throw new Error('Невірний ряд');
    await db.prepare(`DELETE FROM locations WHERE code LIKE ? AND code NOT IN (SELECT loc FROM pallets WHERE loc IS NOT NULL AND status='stored')
      AND code NOT IN (SELECT loc FROM boxes WHERE loc IS NOT NULL AND qty>picked)
      AND code NOT IN (SELECT out_loc FROM orders WHERE out_loc IS NOT NULL)`).bind((['K', 'V'].includes(b.zone) ? b.zone : 'L') + '-' + b.row + '-%').run();
    return { ok: 1 };
  },
  'loc.free': async (db) => (await all(db, `SELECT l.code FROM locations l WHERE l.code LIKE 'L-%' AND NOT EXISTS
    (SELECT 1 FROM pallets p WHERE p.loc=l.code AND p.status='stored') ORDER BY substr(l.code,9,2),l.code LIMIT 300`)).map((x) => x.code),
  'loc.suggest': async (db, b) => {
    const sug = await all(db, `SELECT l.code,(CASE WHEN substr(l.code,3,2) IN (SELECT substr(pl.loc,3,2) FROM pallets pl
      JOIN boxes bx ON bx.pallet_code=pl.code WHERE pl.status='stored' AND pl.loc IS NOT NULL
      AND bx.product_id IN (SELECT product_id FROM boxes WHERE pallet_code=?1)) THEN 1 ELSE 0 END) near
      FROM locations l WHERE l.code LIKE 'L-%' AND NOT EXISTS (SELECT 1 FROM pallets p WHERE p.loc=l.code AND p.status='stored')
      ORDER BY near DESC,substr(l.code,9,2),l.code LIMIT 8`, b.pallet || '');
    const t = await one(db, "SELECT COUNT(*) total,(SELECT COUNT(*) FROM pallets WHERE loc IS NOT NULL AND status='stored') occ FROM locations WHERE code LIKE 'L-%'");
    return { sug, total: t.total, freeN: t.total - t.occ };
  },
  where: async (db) => ({
    store: await all(db, `SELECT p.id product_id,p.name,p.sku,pl.loc,pl.code pallet,SUM(b.qty) qty FROM boxes b
      JOIN pallets pl ON pl.code=b.pallet_code AND pl.status='stored' JOIN products p ON p.id=b.product_id
      GROUP BY p.id,pl.code ORDER BY p.name,pl.loc`),
    pick: await all(db, `SELECT p.id product_id,p.name,p.sku,b.loc,SUM(b.qty-b.picked) qty,COUNT(*) boxes FROM boxes b
      JOIN products p ON p.id=b.product_id WHERE b.loc LIKE 'K-%' AND b.qty>b.picked GROUP BY p.id,b.loc ORDER BY p.name,b.loc`),
  }),
  // лічильники для головної
  dash: async (db) => {
    const d = await one(db, `SELECT
      (SELECT COUNT(*) FROM receipts WHERE COALESCE(status,'open')='open') rcOpen,
      (SELECT COUNT(*) FROM pallets WHERE status='open') palOpen,
      (SELECT COUNT(*) FROM pallets WHERE status='closed') palClosed,
      (SELECT COUNT(DISTINCT p.id) FROM pallets p JOIN boxes b ON b.pallet_code=p.code WHERE p.status IN ('closed','stored') AND p.loc IS NULL) wait,
      (SELECT COUNT(*) FROM locations WHERE code LIKE 'L-%') locTotal,
      (SELECT COUNT(*) FROM pallets WHERE status='stored' AND loc IS NOT NULL) locOcc,
      (SELECT COUNT(*) FROM locations WHERE code LIKE 'K-%') pkTotal,
      (SELECT COUNT(*) FROM orders WHERE status IN ('open','picking')) ordOpen,
      (SELECT COUNT(*) FROM orders WHERE status IN ('check','places','print','putaway')) chkN,
      (SELECT COUNT(*) FROM locations WHERE code LIKE 'V-%') outTotal,
      (SELECT COUNT(*) FROM crates) crTotal,
      (SELECT COUNT(*) FROM crates WHERE status='free') crFree`);
    d.defN = (await deficits(db)).length;
    return d;
  },
  // ---------- Заявки на збір ----------
  'order.save': async (db, b) => {
    if (!b.number || !b.lines?.length) throw new Error('Потрібні номер і хоча б один рядок');
    const r = await db.prepare('INSERT INTO orders(number,customer) VALUES(?,?)').bind(b.number.trim(), (b.customer || '').trim()).run();
    const id = r.meta.last_row_id;
    await db.batch(b.lines.map((l) => db.prepare('INSERT INTO order_lines(order_id,product_id,qty) VALUES(?,?,?)').bind(id, l.product_id, l.qty)));
    return { id };
  },
  'order.del': async (db, b) => {
    if ((await one(db, 'SELECT COUNT(*) c FROM picks WHERE order_id=?', b.id)).c) throw new Error('По заявці вже збирали — видалити не можна');
    await db.batch([db.prepare('DELETE FROM order_lines WHERE order_id=?').bind(b.id), db.prepare('DELETE FROM orders WHERE id=?').bind(b.id)]);
    return { ok: 1 };
  },
  'order.reopen': async (db, b) => {
    await db.batch([db.prepare("UPDATE orders SET status='picking',note=NULL,finished=NULL,handed=NULL,places=NULL,out_loc=NULL,inv_printed=0,lbl_printed=0 WHERE id=?").bind(b.id),
      db.prepare('UPDATE order_lines SET checked=0,chk_qty=NULL WHERE order_id=?').bind(b.id)]);
    return { ok: 1 };
  },
  'order.list': (db) => all(db, `SELECT o.*,(SELECT COALESCE(SUM(qty),0) FROM order_lines WHERE order_id=o.id) need,
    (SELECT COALESCE(SUM(picked),0) FROM order_lines WHERE order_id=o.id) got FROM orders o ORDER BY o.id DESC LIMIT 60`),
  'order.get': async (db, b) => {
    const order = await one(db, 'SELECT * FROM orders WHERE id=?', b.id);
    if (!order) throw new Error('Заявку не знайдено');
    const lines = await all(db, `SELECT l.id,l.product_id,l.qty need,l.picked,p.name,p.sku FROM order_lines l JOIN products p ON p.id=l.product_id WHERE l.order_id=? ORDER BY l.id`, b.id);
    const locs = await all(db, `SELECT product_id,loc,SUM(qty-picked) qty FROM boxes WHERE loc LIKE 'K-%' AND qty>picked
      AND product_id IN (SELECT product_id FROM order_lines WHERE order_id=?) GROUP BY product_id,loc ORDER BY MIN(id)`, b.id);
    const picks = await all(db, 'SELECT k.id,k.qty,k.loc,k.crate,p.name FROM picks k JOIN products p ON p.id=k.product_id WHERE k.order_id=? ORDER BY k.id DESC LIMIT 8', b.id);
    lines.forEach((l) => { l.locs = locs.filter((x) => x.product_id === l.product_id); l.avail = l.locs.reduce((a, x) => a + x.qty, 0); });
    const crates = await all(db, 'SELECT crate,SUM(qty) qty FROM picks WHERE order_id=? AND crate IS NOT NULL GROUP BY crate ORDER BY crate', b.id);
    return { order, lines, picks, crates };
  },
  // взяти товар із місця зони збору (loc) або з конкретної коробки (box)
  pick: async (db, b) => {
    const line = await one(db, 'SELECT l.*,o.status ostatus FROM order_lines l JOIN orders o ON o.id=l.order_id WHERE l.id=?', b.line_id);
    if (!line) throw new Error('Рядок не знайдено');
    if (!['open', 'picking'].includes(line.ostatus)) throw new Error('Заявку вже завершено');
    const left = line.qty - line.picked;
    if (left <= 0) throw new Error('Цей рядок вже зібрано');
    const crate = String(b.crate || '').trim();
    if (!crate) throw new Error('Скануйте ящик, у який кладете товар');
    const cr = await one(db, 'SELECT * FROM crates WHERE code=?', crate);
    if (!cr) throw new Error('Ящика не знайдено: ' + crate);
    if (cr.status === 'busy' && cr.order_id !== line.order_id) throw new Error('Ящик №' + (+crate.slice(1)) + ' вже зайнятий іншою заявкою');
    const want = parseInt(b.qty) || left;
    if (want > left) throw new Error('Потрібно лише ' + left + ' шт');
    const src = b.box
      ? await all(db, "SELECT id,code,qty-picked rem,loc FROM boxes WHERE code=? AND loc LIKE 'K-%' AND qty>picked AND product_id=?", b.box, line.product_id)
      : await all(db, 'SELECT id,code,qty-picked rem,loc FROM boxes WHERE loc=? AND qty>picked AND product_id=? ORDER BY id', b.loc, line.product_id);
    if (!src.length) throw new Error(b.box ? 'Цієї коробки немає в зоні збору, або це інший товар' : 'На цьому місці немає потрібного товару');
    const have = src.reduce((a, x) => a + x.rem, 0);
    if (b.qty && have < want) throw new Error('На місці лише ' + have + ' шт');
    const take = Math.min(want, have);
    let need = take;
    const st = [];
    for (const x of src) {
      if (need <= 0) break;
      const t = Math.min(need, x.rem); need -= t;
      st.push(db.prepare('UPDATE boxes SET picked=picked+? WHERE id=?').bind(t, x.id));
      st.push(db.prepare('INSERT INTO picks(order_id,line_id,product_id,box_code,qty,loc,crate) VALUES(?,?,?,?,?,?,?)').bind(line.order_id, line.id, line.product_id, x.code, t, x.loc, crate));
    }
    st.push(db.prepare('UPDATE order_lines SET picked=picked+? WHERE id=?').bind(take, line.id));
    st.push(db.prepare("UPDATE crates SET status='busy',order_id=? WHERE code=?").bind(line.order_id, crate));
    st.push(db.prepare("UPDATE orders SET status='picking' WHERE id=? AND status='open'").bind(line.order_id));
    await db.batch(st);
    return { took: take, left: left - take };
  },
  'pick.undo': async (db, b) => {
    const k = await one(db, 'SELECT k.*,o.status ostatus FROM picks k JOIN orders o ON o.id=k.order_id WHERE k.id=?', b.id);
    if (!k) throw new Error('Запис не знайдено');
    if (!['open', 'picking'].includes(k.ostatus)) throw new Error('Заявку вже завершено');
    await db.batch([db.prepare('UPDATE boxes SET picked=picked-? WHERE code=?').bind(k.qty, k.box_code),
      db.prepare('UPDATE order_lines SET picked=picked-? WHERE id=?').bind(k.qty, k.line_id), db.prepare('DELETE FROM picks WHERE id=?').bind(b.id),
      db.prepare("UPDATE crates SET status='free',order_id=NULL WHERE code=? AND order_id=? AND NOT EXISTS (SELECT 1 FROM picks WHERE crate=?1 AND order_id=?2)").bind(k.crate || '', k.order_id)]);
    return { ok: 1 };
  },
  // віддати зібрані ящики на перевірку
  'order.handover': async (db, b) => {
    const o = await one(db, 'SELECT status FROM orders WHERE id=?', b.id);
    if (!o || !['open', 'picking'].includes(o.status)) throw new Error('Заявку вже передано на перевірку');
    const g = await one(db, 'SELECT COALESCE(SUM(qty),0) need,COALESCE(SUM(picked),0) got FROM order_lines WHERE order_id=?', b.id);
    if (!g.got) throw new Error('Ще нічого не зібрано');
    const short = g.got < g.need, note = (b.note || '').trim();
    if (short && !note) throw new Error('Не все зібрано — напишіть уточнення');
    await db.batch([
      db.prepare('UPDATE order_lines SET checked=CASE WHEN picked>0 THEN 0 ELSE 1 END,chk_qty=CASE WHEN picked>0 THEN NULL ELSE 0 END WHERE order_id=?').bind(b.id),
      db.prepare("UPDATE orders SET status='check',note=?,handed=CURRENT_TIMESTAMP,places=NULL,out_loc=NULL,inv_printed=0,lbl_printed=0 WHERE id=?").bind(note || null, b.id),
    ]);
    return { ok: 1 };
  },
  // ---------- Ящики ----------
  'crate.gen': async (db, b) => {
    const n = parseInt(b.count);
    if (!(n >= 1 && n <= 500)) throw new Error('Кількість ящиків: від 1 до 500');
    const m = (await one(db, "SELECT COALESCE(MAX(CAST(substr(code,2) AS INTEGER)),0) m FROM crates")).m;
    if (m + n > 9999) throw new Error('Забагато ящиків (максимум 9999)');
    const codes = [];
    for (let i = 1; i <= n; i++) codes.push('C' + String(m + i).padStart(4, '0'));
    const st = [];
    for (let i = 0; i < codes.length; i += 300) st.push(db.prepare('INSERT INTO crates(code) VALUES ' + codes.slice(i, i + 300).map((c) => `('${c}')`).join(',')));
    await db.batch(st);
    return { codes };
  },
  'crate.list': (db) => all(db, 'SELECT c.code,c.status,c.order_id,o.number FROM crates c LEFT JOIN orders o ON o.id=c.order_id ORDER BY c.code'),
  'crate.release': async (db, b) => { await db.prepare("UPDATE crates SET status='free',order_id=NULL WHERE code=?").bind(b.code).run(); return { ok: 1 }; },
  'crate.check': async (db, b) => {
    const c = String(b.code || '').trim(), cr = await one(db, 'SELECT * FROM crates WHERE code=?', c);
    if (!cr) throw new Error('Ящика не знайдено: ' + c);
    if (cr.status === 'busy' && cr.order_id !== parseInt(b.order_id)) {
      const o = await one(db, 'SELECT number FROM orders WHERE id=?', cr.order_id);
      throw new Error('Ящик №' + (+c.slice(1)) + ' зайнятий заявкою № ' + (o ? o.number : '?'));
    }
    return { ok: 1 };
  },
  // ---------- Перевірка накладної ----------
  'check.list': (db) => all(db, `SELECT o.id,o.number,o.customer,o.status,o.handed,o.note,
    (SELECT COUNT(*) FROM order_lines WHERE order_id=o.id AND picked>0) n,
    (SELECT COUNT(*) FROM order_lines WHERE order_id=o.id AND picked>0 AND checked=1) k,
    (SELECT GROUP_CONCAT(DISTINCT crate) FROM picks WHERE order_id=o.id AND crate IS NOT NULL) crates
    FROM orders o WHERE o.status IN ('check','places','print','putaway') ORDER BY o.handed,o.id`),
  'check.get': async (db, b) => {
    const order = await one(db, 'SELECT * FROM orders WHERE id=?', b.id);
    if (!order) throw new Error('Заявку не знайдено');
    const lines = await all(db, `SELECT l.id,l.qty need,l.picked,l.checked,l.chk_qty,p.name,p.sku FROM order_lines l
      JOIN products p ON p.id=l.product_id WHERE l.order_id=? ORDER BY p.name`, b.id);
    const cr = await all(db, 'SELECT line_id,crate,SUM(qty) qty FROM picks WHERE order_id=? GROUP BY line_id,crate ORDER BY crate', b.id);
    lines.forEach((l) => (l.crates = cr.filter((x) => x.line_id === l.id)));
    return { order, lines, crates: [...new Set(cr.map((x) => x.crate).filter(Boolean))].sort() };
  },
  'check.line': async (db, b) => {
    const l = await one(db, 'SELECT l.*,o.status ost FROM order_lines l JOIN orders o ON o.id=l.order_id WHERE l.id=?', b.line_id);
    if (!l) throw new Error('Позицію не знайдено');
    if (l.ost !== 'check') throw new Error('Заявка вже не на етапі перевірки позицій');
    let q = l.picked;
    if (b.qty !== undefined && b.qty !== null && b.qty !== '') { q = parseInt(b.qty); if (!(q >= 0)) throw new Error('Невірна кількість'); }
    await db.prepare('UPDATE order_lines SET checked=1,chk_qty=? WHERE id=?').bind(q, l.id).run();
    const left = (await one(db, 'SELECT COUNT(*) c FROM order_lines WHERE order_id=? AND checked=0', l.order_id)).c;
    if (!left) await db.prepare("UPDATE orders SET status='places' WHERE id=? AND status='check'").bind(l.order_id).run();
    return { left };
  },
  'check.undo': async (db, b) => {
    const l = await one(db, 'SELECT l.order_id,o.status ost FROM order_lines l JOIN orders o ON o.id=l.order_id WHERE l.id=?', b.line_id);
    if (!l) throw new Error('Позицію не знайдено');
    if (!['check', 'places'].includes(l.ost)) throw new Error('Вже не можна скасувати');
    await db.batch([db.prepare('UPDATE order_lines SET checked=0,chk_qty=NULL WHERE id=?').bind(b.line_id),
      db.prepare("UPDATE orders SET status='check' WHERE id=?").bind(l.order_id)]);
    return { ok: 1 };
  },
  // кількість місць на клієнта; ящики звільняються
  'check.places': async (db, b) => {
    const o = await one(db, 'SELECT status FROM orders WHERE id=?', b.id);
    if (!o || !['places', 'print', 'putaway'].includes(o.status)) throw new Error('Спершу перевірте всі позиції');
    const n = parseInt(b.places);
    if (!(n >= 1 && n <= 99)) throw new Error('Кількість місць: від 1 до 99');
    await db.batch([
      db.prepare("UPDATE orders SET places=?,status='print',inv_printed=0,lbl_printed=0,out_loc=NULL WHERE id=?").bind(n, b.id),
      db.prepare("UPDATE crates SET status='free',order_id=NULL WHERE order_id=?").bind(b.id),
    ]);
    return { ok: 1 };
  },
  'check.printed': async (db, b) => {
    const o = await one(db, 'SELECT status FROM orders WHERE id=?', b.id);
    if (!o || !['print', 'putaway', 'done'].includes(o.status)) throw new Error('Друк ще не потрібен');
    const col = b.what === 'inv' ? 'inv_printed' : b.what === 'lbl' ? 'lbl_printed' : null;
    if (!col) throw new Error('Невідомий документ');
    await db.prepare(`UPDATE orders SET ${col}=1 WHERE id=?`).bind(b.id).run();
    await db.prepare("UPDATE orders SET status='putaway' WHERE id=? AND status='print' AND inv_printed=1 AND lbl_printed=1").bind(b.id).run();
    return { ok: 1 };
  },
  'check.putaway': async (db, b) => {
    const o = await one(db, 'SELECT status FROM orders WHERE id=?', b.id);
    if (!o || o.status !== 'putaway') throw new Error('Спершу надрукуйте накладну й усі наклейки');
    const loc = String(b.loc || '').trim();
    if (!/^V-\d{2}-\d{2}-\d{2}$/.test(loc)) throw new Error('Це не місце відправки — скануйте штрихкод, що починається з V');
    if (!(await one(db, 'SELECT code FROM locations WHERE code=?', loc))) throw new Error('Такого місця немає: ' + loc);
    await db.prepare("UPDATE orders SET status='done',out_loc=?,finished=CURRENT_TIMESTAMP WHERE id=?").bind(loc, b.id).run();
    return { ok: 1 };
  },
  'check.ready': (db) => all(db, "SELECT id,number,customer,places,out_loc,finished,note FROM orders WHERE status='done' ORDER BY finished DESC,id DESC LIMIT 40"),
  'loc.out': (db) => all(db, "SELECT l.code,(SELECT COUNT(*) FROM orders o WHERE o.out_loc=l.code AND o.status='done') n FROM locations l WHERE l.code LIKE 'V-%' ORDER BY l.code LIMIT 300"),
  // ---------- Поповнення зони збору ----------
  'repl.list': (db) => deficits(db),
  'repl.sources': async (db, b) => {
    const pid = parseInt(b.product_id), product = await one(db, 'SELECT * FROM products WHERE id=?', pid);
    if (!product) throw new Error('Товар не знайдено');
    const pallets = await all(db, `SELECT pl.code,pl.loc,COUNT(b.id) boxes,SUM(b.qty) qty,MIN(b.qty) per FROM boxes b
      JOIN pallets pl ON pl.code=b.pallet_code WHERE b.product_id=? AND pl.status IN ('stored','closed') GROUP BY pl.code ORDER BY pl.id`, pid);
    const mine = await all(db, "SELECT loc,SUM(qty-picked) qty FROM boxes WHERE product_id=? AND loc LIKE 'K-%' AND qty>picked GROUP BY loc ORDER BY MIN(id)", pid);
    const free = (await all(db, "SELECT code FROM locations WHERE code LIKE 'K-%' AND code NOT IN (SELECT loc FROM boxes WHERE loc IS NOT NULL AND qty>picked) ORDER BY code LIMIT 300")).map((x) => x.code);
    const d = (await deficits(db)).find((x) => x.product_id === pid);
    return { product, pallets, mine, free, need: d ? d.need : 0, avail: mine.reduce((a, x) => a + x.qty, 0), deficit: d ? d.deficit : 0 };
  },
  'pallet.take': async (db, b) => {
    const n = parseInt(b.count);
    if (!(n >= 1)) throw new Error('Вкажіть кількість коробок');
    const pl = await one(db, 'SELECT status FROM pallets WHERE code=?', b.pallet);
    if (!pl || !['stored', 'closed'].includes(pl.status)) throw new Error('Палета не на нашому складі');
    const rows = await all(db, 'SELECT id FROM boxes WHERE pallet_code=? AND product_id=? ORDER BY id LIMIT ?', b.pallet, parseInt(b.product_id), n);
    if (rows.length < n) throw new Error('На палеті лише ' + rows.length + ' кор. цього товару');
    return moveBoxes(db, rows.map((x) => x.id), b.loc);
  },
  'box.topick': async (db, b) => {
    const bx = await one(db, 'SELECT b.id,b.pallet_code,b.loc,b.product_id,pl.status FROM boxes b LEFT JOIN pallets pl ON pl.code=b.pallet_code WHERE b.code=?', b.box);
    if (!bx) throw new Error('Коробку не знайдено: ' + b.box);
    if (b.product_id && bx.product_id !== parseInt(b.product_id)) throw new Error('Це коробка іншого товару');
    if (bx.loc) throw new Error('Коробка вже в зоні збору (' + bx.loc.slice(2) + ')');
    if (!bx.pallet_code) throw new Error('Коробка не на палеті');
    if (!['stored', 'closed'].includes(bx.status)) throw new Error('Палета ще не прийнята на склад');
    return moveBoxes(db, [bx.id], b.loc);
  },
  'pallet.list': (db) => all(db, `SELECT p.code,p.status,COUNT(b.id) boxes,COALESCE(SUM(b.qty),0) qty
    FROM pallets p LEFT JOIN boxes b ON b.pallet_code=p.code WHERE p.status IN ('open','closed')
    GROUP BY p.id ORDER BY p.id DESC LIMIT 30`),
  'pallet.new': async (db) => {
    await db.batch([db.prepare('INSERT INTO pallets(status) VALUES(?)').bind('open'),
      db.prepare("UPDATE pallets SET code='P'||printf('%06d',id) WHERE code IS NULL")]);
    return one(db, 'SELECT * FROM pallets ORDER BY id DESC LIMIT 1');
  },
  'pallet.get': (db, b) => summary(db, b.pallet),
  'pallet.add': async (db, b) => {
    const p = await one(db, 'SELECT * FROM pallets WHERE code=?', b.pallet);
    if (!p) throw new Error('Палету не знайдено');
    if (p.status !== 'open') throw new Error('Палета ' + b.pallet + ' вже закрита');
    const bx = await one(db, 'SELECT b.*,pr.name FROM boxes b JOIN products pr ON pr.id=b.product_id WHERE b.code=?', b.box);
    if (!bx) throw new Error('Коробку не знайдено: ' + b.box);
    if (bx.pallet_code) throw new Error(bx.pallet_code === b.pallet ? 'Ця коробка вже на цій палеті' : 'Коробка вже на палеті ' + bx.pallet_code);
    if (!b.mixed) {
      const other = await one(db, 'SELECT 1 x FROM boxes WHERE pallet_code=? AND product_id<>? LIMIT 1', b.pallet, bx.product_id);
      if (other) throw new Error('Інший товар (' + bx.name + ') — на палеті вже лежить не цей товар');
    }
    if (bx.loc && bx.picked > 0) throw new Error('Коробка частково використана в зоні збору — повернути не можна');
    await db.prepare('UPDATE boxes SET pallet_code=?,loc=NULL WHERE id=?').bind(b.pallet, bx.id).run();
    return { ...(await summary(db, b.pallet)), added: bx };
  },
  'pallet.remove': async (db, b) => {
    const bx = await one(db, 'SELECT b.pallet_code,p.status FROM boxes b JOIN pallets p ON p.code=b.pallet_code WHERE b.code=?', b.box);
    if (!bx) throw new Error('Коробка не на палеті');
    if (bx.status !== 'open') throw new Error('Палета закрита');
    await db.prepare('UPDATE boxes SET pallet_code=NULL WHERE code=?').bind(b.box).run();
    return summary(db, bx.pallet_code);
  },
  'pallet.close': async (db, b) => {
    await db.prepare("UPDATE pallets SET status='closed' WHERE code=? AND status='open'").bind(b.pallet).run();
    return summary(db, b.pallet);
  },
  'pallet.ship': async (db, b) => {
    const w = await one(db, 'SELECT * FROM warehouses WHERE code=?', b.wh);
    if (!w) throw new Error('Склад не знайдено: ' + b.wh);
    const s = await summary(db, b.pallet);
    if (s.pallet.status === 'shipped') throw new Error('Палета вже відправлена → ' + s.pallet.dest);
    if (!s.items.length) throw new Error('Палета порожня');
    await db.batch([
      db.prepare("UPDATE pallets SET status='shipped',dest=?,loc=NULL WHERE code=?").bind(w.name, b.pallet),
      db.prepare('INSERT INTO moves(pallet_code,wh_code) VALUES(?,?)').bind(b.pallet, b.wh),
    ]);
    return summary(db, b.pallet);
  },
  info: async (db, b) => {
    const c = (b.code || '').trim();
    if (c[0] === 'B') {
      const box = await one(db, 'SELECT b.*,p.name,p.sku FROM boxes b JOIN products p ON p.id=b.product_id WHERE b.code=?', c);
      if (!box) throw new Error('Не знайдено: ' + c);
      return { type: 'box', box };
    }
    if (c[0] === 'P') return { type: 'pallet', ...(await summary(db, c)) };
    if (c.startsWith('W-')) {
      const wh = await one(db, 'SELECT * FROM warehouses WHERE code=?', c);
      if (!wh) throw new Error('Не знайдено: ' + c);
      const moves = await all(db, `SELECT m.ts,m.pallet_code,(SELECT GROUP_CONCAT(p.name||' — '||q.qty||' шт',', ') FROM
        (SELECT product_id,SUM(qty) qty FROM boxes WHERE pallet_code=m.pallet_code GROUP BY product_id) q JOIN products p ON p.id=q.product_id) content
        FROM moves m WHERE m.wh_code=? ORDER BY m.id DESC LIMIT 100`, c);
      return { type: 'wh', wh, moves };
    }
    if (c.startsWith('L-')) {
      const loc = await one(db, 'SELECT * FROM locations WHERE code=?', c);
      if (!loc) throw new Error('Не знайдено місце: ' + c);
      const pl = await one(db, "SELECT code FROM pallets WHERE loc=? AND status='stored'", c);
      return { type: 'loc', loc, pallet: pl ? await summary(db, pl.code) : null };
    }
    if (/^C\d{4}$/.test(c)) {
      const crate = await one(db, 'SELECT * FROM crates WHERE code=?', c);
      if (!crate) throw new Error('Не знайдено ящик: ' + c);
      const order = crate.order_id ? await one(db, 'SELECT number,customer FROM orders WHERE id=?', crate.order_id) : null;
      const items = crate.order_id ? await all(db, 'SELECT p.name,SUM(k.qty) qty FROM picks k JOIN products p ON p.id=k.product_id WHERE k.crate=? AND k.order_id=? GROUP BY p.id', c, crate.order_id) : [];
      return { type: 'crate', crate, order, items };
    }
    if (c.startsWith('V-')) {
      const loc = await one(db, 'SELECT * FROM locations WHERE code=?', c);
      if (!loc) throw new Error('Не знайдено місце: ' + c);
      const orders = await all(db, "SELECT number,customer,places FROM orders WHERE out_loc=? AND status='done' ORDER BY id", c);
      return { type: 'oloc', loc, orders };
    }
    if (c.startsWith('K-')) {
      const loc = await one(db, 'SELECT * FROM locations WHERE code=?', c);
      if (!loc) throw new Error('Не знайдено місце: ' + c);
      const boxes = await all(db, 'SELECT b.code,b.qty-b.picked rem,p.name FROM boxes b JOIN products p ON p.id=b.product_id WHERE b.loc=? AND b.qty>b.picked ORDER BY b.id', c);
      return { type: 'ploc', loc, boxes };
    }
    throw new Error('Невідомий штрихкод: ' + c);
  },
};

export async function onRequestPost({ request, env, params }) {
  const a = [].concat(params.path).join('/');
  const b = await request.json().catch(() => ({}));
  if (ADMIN.has(a) && (!env.ADMIN_PIN || request.headers.get('x-pin') !== env.ADMIN_PIN)) return J({ error: 'Невірний PIN адміна' }, 403);
  const h = H[a];
  if (!h) return J({ error: 'Невідомий запит' }, 404);
  try {
    if (!ready) {
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
      for (const q of MIGR) { try { await env.DB.prepare(q).run(); } catch {} }
      ready = true;
    }
    return J(await h(env.DB, b));
  } catch (e) { return J({ error: e.message }, 400); }
}
