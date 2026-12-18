// KAMBERG WMS — API (Cloudflare Pages Functions + D1, binding name: DB)
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const ADMIN = new Set(['product.save', 'receipt.save', 'wh.save']);
const all = async (db, sql, ...p) => (await db.prepare(sql).bind(...p).all()).results;
const one = async (db, sql, ...p) => (await all(db, sql, ...p))[0];

async function summary(db, code) {
  const pallet = await one(db, 'SELECT * FROM pallets WHERE code=?', code);
  if (!pallet) throw new Error('Палету не знайдено: ' + code);
  const items = await all(db, `SELECT p.id product_id,p.name,p.sku,SUM(b.qty) qty,COUNT(*) boxes
    FROM boxes b JOIN products p ON p.id=b.product_id WHERE b.pallet_code=? GROUP BY p.id`, code);
  return { pallet, items };
}

const H = {
  'product.list': (db) => all(db, 'SELECT * FROM products ORDER BY name'),
  'product.save': async (db, b) => {
    if (!b.sku || !b.name) throw new Error('Потрібні артикул і назва');
    if (b.id) await db.prepare('UPDATE products SET sku=?,name=? WHERE id=?').bind(b.sku.trim(), b.name.trim(), b.id).run();
    else await db.prepare('INSERT INTO products(sku,name) VALUES(?,?)').bind(b.sku.trim(), b.name.trim()).run();
    return { ok: 1 };
  },
  'wh.list': (db) => all(db, 'SELECT * FROM warehouses ORDER BY name'),
  'wh.save': async (db, b) => {
    const c = (b.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!c || !b.name) throw new Error('Потрібні код (латиницею) і назва');
    await db.prepare('INSERT OR REPLACE INTO warehouses(code,name) VALUES(?,?)').bind('W-' + c, b.name.trim()).run();
    return { ok: 1 };
  },
  'receipt.list': (db) => all(db, 'SELECT * FROM receipts ORDER BY id DESC LIMIT 50'),
  'receipt.save': async (db, b) => {
    if (!b.number || !b.lines?.length) throw new Error('Потрібні номер і хоча б один рядок');
    const r = await db.prepare('INSERT INTO receipts(number) VALUES(?)').bind(b.number.trim()).run();
    const id = r.meta.last_row_id;
    await db.batch(b.lines.map((l) => db.prepare('INSERT INTO receipt_lines(receipt_id,product_id,qty) VALUES(?,?,?)').bind(id, l.product_id, l.qty)));
    return { id };
  },
  'receipt.get': async (db, b) => ({
    receipt: await one(db, 'SELECT * FROM receipts WHERE id=?', b.id),
    lines: await all(db, `SELECT l.product_id,l.qty expected,p.name,p.sku,
      COALESCE((SELECT SUM(qty) FROM boxes WHERE receipt_id=l.receipt_id AND product_id=l.product_id),0) marked
      FROM receipt_lines l JOIN products p ON p.id=l.product_id WHERE l.receipt_id=?`, b.id),
  }),
  'boxes.list': (db, b) => all(db, `SELECT b.code,b.qty,p.name,p.sku FROM boxes b JOIN products p ON p.id=b.product_id
    WHERE b.receipt_id=? AND b.product_id=? ORDER BY b.id`, b.receipt_id, b.product_id),
  // Маркування: рахуємо коробки і створюємо їх зі штрихкодами
  mark: async (db, b) => {
    const per = parseInt(b.per_box);
    if (!per || per < 1) throw new Error('Вкажіть кількість в коробці');
    const l = await one(db, 'SELECT qty FROM receipt_lines WHERE receipt_id=? AND product_id=?', b.receipt_id, b.product_id);
    if (!l) throw new Error('Немає такого рядка в накладній');
    const m = await one(db, 'SELECT COALESCE(SUM(qty),0) s, COALESCE(MAX(id),0) mx FROM boxes WHERE receipt_id=? AND product_id=?', b.receipt_id, b.product_id);
    let left = l.qty - m.s;
    if (left <= 0) throw new Error('Цей товар вже повністю промарковано');
    const st = [];
    while (left > 0) {
      const q = Math.min(per, left);
      st.push(db.prepare('INSERT INTO boxes(product_id,receipt_id,qty) VALUES(?,?,?)').bind(b.product_id, b.receipt_id, q));
      left -= q;
    }
    st.push(db.prepare("UPDATE boxes SET code='B'||printf('%07d',id) WHERE code IS NULL"));
    await db.batch(st);
    return all(db, `SELECT b.code,b.qty,p.name,p.sku FROM boxes b JOIN products p ON p.id=b.product_id
      WHERE b.receipt_id=? AND b.product_id=? AND b.id>? ORDER BY b.id`, b.receipt_id, b.product_id, m.mx);
  },
  'pallet.new': async (db) => {
    await db.batch([db.prepare('INSERT INTO pallets(status) VALUES(?)').bind('open'),
      db.prepare("UPDATE pallets SET code='P'||printf('%06d',id) WHERE code IS NULL")]);
    return one(db, 'SELECT * FROM pallets ORDER BY id DESC LIMIT 1');
  },
  'pallet.add': async (db, b) => {
    const p = await one(db, 'SELECT * FROM pallets WHERE code=?', b.pallet);
    if (!p) throw new Error('Палету не знайдено');
    if (p.status !== 'open') throw new Error('Палета закрита');
    const bx = await one(db, 'SELECT * FROM boxes WHERE code=?', b.box);
    if (!bx) throw new Error('Коробку не знайдено: ' + b.box);
    if (bx.pallet_code) throw new Error(bx.pallet_code === b.pallet ? 'Ця коробка вже на цій палеті' : 'Коробка вже на палеті ' + bx.pallet_code);
    const other = await one(db, 'SELECT 1 x FROM boxes WHERE pallet_code=? AND product_id<>? LIMIT 1', b.pallet, bx.product_id);
    if (other) throw new Error('На палеті вже інший товар — пропущено');
    await db.prepare('UPDATE boxes SET pallet_code=? WHERE id=?').bind(b.pallet, bx.id).run();
    return summary(db, b.pallet);
  },
  'pallet.close': async (db, b) => {
    await db.prepare("UPDATE pallets SET status='closed' WHERE code=? AND status='open'").bind(b.pallet).run();
    return summary(db, b.pallet);
  },
  'pallet.ship': async (db, b) => {
    const w = await one(db, 'SELECT * FROM warehouses WHERE code=?', b.wh);
    if (!w) throw new Error('Склад не знайдено: ' + b.wh);
    const s = await summary(db, b.pallet);
    if (!s.items.length) throw new Error('Палета порожня');
    await db.batch([
      db.prepare("UPDATE pallets SET status='shipped',dest=? WHERE code=?").bind(w.name, b.pallet),
      db.prepare('INSERT INTO moves(pallet_code,wh_code) VALUES(?,?)').bind(b.pallet, b.wh),
    ]);
    return { ...(await summary(db, b.pallet)), wh: w };
  },
  // Інформація: будь-який штрихкод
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
    throw new Error('Невідомий штрихкод: ' + c);
  },
};

export async function onRequestPost({ request, env, params }) {
  const a = [].concat(params.path).join('/');
  const b = await request.json().catch(() => ({}));
  if (ADMIN.has(a) && (!env.ADMIN_PIN || request.headers.get('x-pin') !== env.ADMIN_PIN)) return J({ error: 'Невірний PIN адміна' }, 403);
  const h = H[a];
  if (!h) return J({ error: 'Невідомий запит' }, 404);
  try { return J(await h(env.DB, b)); } catch (e) { return J({ error: e.message }, 400); }
}
