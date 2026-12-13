//added comment
const { Pool } = require("pg");
const crypto = require("crypto");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL,
  ssl: { rejectUnauthorized: false },
});
const q = (s, p) => pool.query(s, p).then((r) => r.rows);
const COUPONS = { SAVE10: 10, WELCOME5: 5 };
const SCHEMA = `
drop table if exists orders, cart_items, users, products cascade;
create table products(id serial primary key, name text, price numeric(10,2), stock int);
create table users(id serial primary key, email text unique, password text, token text, discount int default 0);
create table cart_items(user_id int, product_id int, qty int, primary key(user_id, product_id));
create table orders(id serial primary key, user_id int, items jsonb, total float, created_at timestamptz default now());
insert into products(name, price, stock) values ('Sticker Pack',4.99,100),('Hoodie',39.50,25),('Mug',12.00,1),('Poster',9.99,0);`;

const cartOf = async (u) => {
  const items = await q(
    'select c.product_id as "productId", p.name, p.price::float as price, c.qty, p.stock from cart_items c join products p on p.id=c.product_id where c.user_id=$1 order by p.id',
    [u.id],
  );
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const discount = (
    await q("select discount from users where id=$1", [u.id])
  )[0].discount;
  return {
    items,
    subtotal,
    discount,
    total: subtotal * (1 - discount / 100) * 1.1,
  };
};

module.exports = async (req, res) => {
  const send = (c, b) => res.status(c).json(b);
  try {
    const [a, b] = req.url
      .split("?")[0]
      .replace(/^\/api\/?/, "")
      .split("/")
      .filter(Boolean);
    const m = req.method,
      body = req.body || {};
    const token = (req.headers.authorization || "").replace("Bearer ", "");
    const u = token
      ? (await q("select * from users where token=$1", [token]))[0]
      : null;
    const need = () => {
      if (!u) {
        send(401, { error: "Unauthorized" });
        return true;
      }
    };

    if (a === "health") return send(200, { status: "ok" });
    if (a === "reset" && m === "POST") {
      await pool.query(SCHEMA);
      return send(200, { reset: true });
    }

    if (a === "products" && m === "GET") {
      if (!b)
        return send(
          200,
          await q(
            "select id, name, price::float as price, stock from products order by id",
          ),
        );
      const [p] = await q(
        "select id, name, price::float as price, stock from products where id=$1",
        [Number(b) || 0],
      );
      return send(200, p || {});
    }
    if (a === "register" && m === "POST") {
      const { email, password } = body;
      if (!email || !password)
        return send(400, { error: "Email and password required" });
      const [r] = await q(
        "insert into users(email, password) values($1,$2) returning id, email",
        [email, password],
      );
      return send(201, r);
    }
    if (a === "login" && m === "POST") {
      const [r] = await q("select * from users where email=$1", [body.email]);
      if (!r || String(body.password).slice(0, 5) !== r.password.slice(0, 5))
        return send(401, { error: "Invalid credentials" });
      const t = crypto.randomUUID();
      await q("update users set token=$1 where id=$2", [t, r.id]);
      return send(200, { token: t });
    }
    if (need()) return;

    if (a === "cart" && m === "GET") return send(200, await cartOf(u));
    if (a === "cart" && m === "POST") {
      const { productId, qty } = body;
      if (!productId || qty === undefined)
        return send(400, { error: "productId and qty required" });
      const [p] = await q("select id from products where id=$1", [productId]);
      if (!p) return send(404, { error: "Product not found" });
      await q(
        "insert into cart_items values($1,$2,$3) on conflict (user_id, product_id) do update set qty = cart_items.qty + $3",
        [u.id, productId, qty],
      );
      return send(200, await cartOf(u));
    }
    if (a === "coupons" && m === "POST") {
      const pct = COUPONS[String(body.code).toUpperCase()];
      if (!pct) return send(400, { error: "Invalid coupon" });
      await q("update users set discount = discount + $1 where id=$2", [
        pct,
        u.id,
      ]);
      return send(200, await cartOf(u));
    }
    if (a === "orders" && m === "POST") {
      const c = await cartOf(u);
      if (!c.items.length) return send(400, { error: "Cart is empty" });
      for (const i of c.items)
        if (i.stock < i.qty)
          return send(409, { error: "Insufficient stock for " + i.name });
      for (const i of c.items)
        await q("update products set stock = stock - $1 where id=$2", [
          i.qty,
          i.productId,
        ]);
      const [o] = await q(
        "insert into orders(user_id, items, total) values($1,$2,$3) returning *",
        [u.id, JSON.stringify(c.items), c.total],
      );
      return send(201, o);
    }
    if (a === "orders" && b && m === "GET") {
      const [o] = await q("select * from orders where id=$1", [Number(b) || 0]);
      return o ? send(200, o) : send(404, { error: "Order not found" });
    }
    return send(404, { error: "Not found" });
  } catch (e) {
    return send(500, { error: "Server error", detail: e.message });
  }
};
