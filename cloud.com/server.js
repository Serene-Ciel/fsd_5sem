"use strict";

const express = require("express");
const { Pool } = require("pg");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, randomBytes, createHash, scrypt: deriveKey, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");

const HOST = "0.0.0.0";
const PORT = process.env.PORT || 10000;
const ORDER_FILE = path.join(__dirname, "orders.json");
const ACCOUNT_FILE = path.join(__dirname, "accounts.json");
const NEWSLETTER_FILE = path.join(__dirname, "newsletter.json");
const INQUIRY_FILE = path.join(__dirname, "inquiries.json");
const ACTIVITY_FILE = path.join(__dirname, "activity.json");
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const scrypt = promisify(deriveKey);
const sessions = new Map();
const adminSessions = new Map();
const adminLoginAttempts = new Map();
const ORDER_STATUSES = ["received", "confirmed", "shipped", "delivered", "cancelled"];
const PAYMENT_METHODS = ["upi_qr_confirmation", "cash_on_delivery", "bank_transfer"];
const INQUIRY_TOPICS = ["Product advice", "Order support", "Returns and refunds", "Other"];
const GEMINI_MODEL_FALLBACK_ORDER = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
const seedProducts = [
  { id: "oud-wood", brand: "Chanel", name: "Coco Noir Eau de Parfum", note: "A luminous amber fragrance with a softly sensual finish.", price: 22750, regular: 26500, rating: 4.9, reviews: 124, category: "amber", image: "hero-amber.jpg", stock: true },
  { id: "bleu-de-chanel", brand: "Chanel", name: "Bleu de Chanel Eau de Parfum", note: "A confident aromatic wood with a fresh, polished edge.", price: 22900, regular: 25500, rating: 4.8, reviews: 86, category: "oud", image: "hero-noir.jpg", stock: true, hasVariants: true, variants: [{ id: "bleu-de-chanel-50", label: "50ml", price: 16900, regular: 19500, stock: true }, { id: "bleu-de-chanel", label: "100ml", price: 22900, regular: 25500, stock: true }] },
  { id: "versace-eros", brand: "Versace", name: "Eros Eau de Toilette", note: "A bold aromatic fougère with warm woods and amber.", price: 10800, regular: 13500, rating: 4.9, reviews: 213, category: "oud", image: "oud-satin.jpg", stock: true },
  { id: "le-labo-santal", brand: "Le Labo", name: "Santal 33 Eau de Parfum", note: "A modern icon: dry woods, cardamom and leather.", price: 24600, regular: 28500, rating: 4.8, reviews: 176, category: "amber", image: "gift-box.jpg", stock: true },
  { id: "chanel-no5", brand: "Chanel", name: "N°5 Eau de Parfum", note: "A timeless floral aldehyde, composed with quiet confidence.", price: 15750, regular: 18500, rating: 4.8, reviews: 93, category: "vanilla", image: "do-son.jpg", stock: true },
  { id: "mancera-discovery", brand: "Mancera", name: "Mancera Discovery Collection", note: "A vibrant introduction to the house's signature compositions.", price: 6900, regular: 8200, rating: 4.9, reviews: 41, category: "travel", image: "collection.jpg", stock: true },
  { id: "prada-edp", brand: "Prada", name: "Prada Eau de Parfum", note: "Refined woods and modern character in a clean, confident scent.", price: 28900, regular: 33000, rating: 4.9, reviews: 58, category: "amber", image: "guidance.jpg", stock: true },
  { id: "travel-gift-set", brand: "Dior", name: "Discovery Gift Set · Regular", note: "A beautifully presented edit of fragrances, ready to gift.", price: 8900, regular: 10500, rating: 4.9, reviews: 38, category: "travel", image: "travel-set.jpg", stock: true },
  { id: "travel-discovery-mini", brand: "Dior", name: "Discovery Gift Set · Mini", note: "A pocket-sized fragrance discovery, ready to take anywhere.", price: 4900, regular: 5800, rating: 4.9, reviews: 38, category: "travel", image: "travel-set.jpg", stock: true },
  { id: "zara-seoul", brand: "Zara", name: "Seoul Eau de Parfum", note: "A modern, easy-wearing scent with a bright, clean character.", price: 3900, regular: 4900, rating: 4.7, reviews: 67, category: "vanilla", image: "vanille-antique.jpg", stock: false },
  { id: "bleu-de-chanel-50", brand: "Chanel", name: "Bleu de Chanel · 50ml", note: "A confident aromatic wood with a fresh, polished edge.", price: 16900, regular: 19500, rating: 4.8, reviews: 86, category: "size", image: "hero-noir.jpg", stock: true, hidden: true }
];
let products = seedProducts;
let pool = null;

async function withTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Could not roll back database transaction:", rollbackError);
    }
    throw error;
  } finally {
    client.release();
  }
}

function toStoreProduct(row) {
  const price50ml = Number(row.price_50ml);
  const price100ml = Number(row.price_100ml);
  const discount = Number(row.discount_pct) || 0;
  return {
    id: row.id,
    brand: row.brand,
    name: row.name,
    note: row.notes,
    price: price100ml,
    regular: discount ? Math.round(price100ml / (1 - discount / 100)) : price100ml,
    price50ml,
    price100ml,
    rating: Number(row.rating) || 0,
    reviews: 0,
    category: row.category,
    image: row.image_url,
    stock: Number(row.stock) > 0,
    stockCount: Number(row.stock) || 0,
    hasVariants: true,
    discount_pct: discount,
    variants: [
      { id: row.id, label: "50ml", size: "50ml", price: price50ml, regular: price50ml, stock: Number(row.stock) > 0 },
      { id: row.id, label: "100ml", size: "100ml", price: price100ml, regular: price100ml, stock: Number(row.stock) > 0 }
    ]
  };
}

async function initializeDatabase() {
  if (!DATABASE_URL) return;
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: /localhost|127\.0\.0\.1/i.test(DATABASE_URL) ? undefined : { rejectUnauthorized: false }
  });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      brand TEXT NOT NULL,
      category TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      price_50ml NUMERIC(10, 2) NOT NULL,
      price_100ml NUMERIC(10, 2) NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      rating NUMERIC(2, 1) NOT NULL DEFAULT 0,
      discount_pct INTEGER NOT NULL DEFAULT 0,
      image_url TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      address TEXT NOT NULL,
      items_json JSONB NOT NULL,
      coupon_code TEXT,
      total_amount NUMERIC(12, 2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'received',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      account_id UUID REFERENCES users(id) ON DELETE SET NULL
    );
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES users(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS orders_account_created_idx ON orders (account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS inquiries (
      id TEXT PRIMARY KEY,
      account_id UUID REFERENCES users(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      topic TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS activity_events (
      id BIGSERIAL PRIMARY KEY,
      account_id UUID REFERENCES users(id) ON DELETE SET NULL,
      actor_email TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS activity_created_idx ON activity_events (created_at DESC);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      account_id UUID REFERENCES users(id) ON DELETE CASCADE,
      admin_email TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((account_id IS NOT NULL) <> (admin_email IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions (expires_at);
    CREATE TABLE IF NOT EXISTS coupons (
      code TEXT PRIMARY KEY,
      discount_pct INTEGER NOT NULL,
      min_order_value NUMERIC(12, 2) NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT TRUE
    );
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id BIGSERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM products");
  if (!rows[0].count) {
    for (const product of seedProducts.filter(item => !item.hidden)) {
      const size50 = product.variants?.find(item => item.label === "50ml")?.price ?? Math.round(product.price * 0.72);
      const size100 = product.variants?.find(item => item.label === "100ml")?.price ?? product.price;
      const discount = Math.max(0, Math.min(90, Math.round((1 - product.price / product.regular) * 100)));
      await pool.query(
        `INSERT INTO products (id, name, brand, category, notes, price_50ml, price_100ml, stock, rating, discount_pct, image_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
        [product.id, product.name, product.brand, product.category, product.note, size50, size100, product.stock ? 12 : 0, product.rating, discount, product.image]
      );
    }
  }
  await pool.query(
    "INSERT INTO coupons (code, discount_pct, min_order_value, active) VALUES ('SILLAGE10', 10, 0, TRUE) ON CONFLICT (code) DO NOTHING"
  );
  await pool.query("DELETE FROM sessions WHERE expires_at <= NOW()");
  await refreshProducts();
}

async function refreshProducts() {
  if (!pool) return;
  const { rows } = await pool.query("SELECT * FROM products ORDER BY name");
  products = rows.map(toStoreProduct);
}

function orderFromRow(row) {
  const address = JSON.parse(row.address);
  const savedItems = row.items_json;
  return {
    orderId: row.id,
    createdAt: row.created_at,
    status: row.status,
    customer: address,
    items: savedItems.items,
    couponCode: row.coupon_code,
    total: Number(row.total_amount),
    paymentMethod: savedItems.paymentMethod
  };
}

function publicOrderSummary(order) {
  return {
    orderId: order.orderId,
    createdAt: order.createdAt,
    status: order.status,
    items: order.items,
    couponCode: order.couponCode,
    total: order.total,
    paymentMethod: order.paymentMethod
  };
}

async function loadAccountOrders(accountId) {
  if (pool) {
    const { rows } = await pool.query(
      "SELECT * FROM orders WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100",
      [accountId]
    );
    return rows.map(orderFromRow).map(publicOrderSummary);
  }
  let orders = [];
  try {
    orders = JSON.parse(await fs.readFile(ORDER_FILE, "utf8"));
    if (!Array.isArray(orders)) throw new Error("Order data file must contain an array.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return orders.filter(order => order.accountId === accountId).slice(-100).reverse().map(publicOrderSummary);
}

function validateProduct(body) {
  const id = typeof body?.id === "string" ? body.id.trim().toLowerCase() : "";
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const brand = typeof body?.brand === "string" ? body.brand.trim() : "";
  const category = typeof body?.category === "string" ? body.category.trim().toLowerCase() : "";
  const notes = typeof body?.notes === "string" ? body.notes.trim() : "";
  const imageUrl = typeof body?.image_url === "string" ? body.image_url.trim() : "";
  const price50ml = Number(body?.price_50ml);
  const price100ml = Number(body?.price_100ml);
  const stock = Number(body?.stock);
  const rating = Number(body?.rating);
  const discountPct = Number(body?.discount_pct);
  if (!/^[a-z0-9-]{2,80}$/.test(id)) return { error: "Product ID must use 2–80 lowercase letters, numbers, or hyphens." };
  if (!name || name.length > 160 || !brand || brand.length > 100 || !category || category.length > 80) return { error: "Enter a product name, brand, and category." };
  if (!Number.isFinite(price50ml) || price50ml <= 0 || !Number.isFinite(price100ml) || price100ml <= 0) return { error: "Enter valid 50ml and 100ml prices." };
  if (!Number.isInteger(stock) || stock < 0 || !Number.isFinite(rating) || rating < 0 || rating > 5
    || !Number.isInteger(discountPct) || discountPct < 0 || discountPct > 90) return { error: "Check stock, rating, and discount values." };
  if (imageUrl && !/^[a-z0-9-]+\.jpg$/i.test(imageUrl)) return { error: "Product image must be a JPG filename from the images folder." };
  return { product: { id, name, brand, category, notes, imageUrl, price50ml, price100ml, stock, rating, discountPct } };
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

let activityWriteQueue = Promise.resolve();
async function writeActivity(event, client = null) {
  const record = { ...event, createdAt: new Date().toISOString() };
  if (pool) {
    const executor = client || pool;
    await executor.query(
      `INSERT INTO activity_events (account_id, actor_email, action, entity_type, entity_id, details, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [record.accountId || null, record.actorEmail || null, record.action, record.entityType,
        record.entityId || null, JSON.stringify(record.details || {}), record.createdAt]
    );
    return;
  }
  const write = async () => {
    let events = [];
    try {
      events = JSON.parse(await fs.readFile(ACTIVITY_FILE, "utf8"));
      if (!Array.isArray(events)) throw new Error("Activity data file must contain an array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    events.push(record);
    const temporaryFile = `${ACTIVITY_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(events, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, ACTIVITY_FILE);
  };
  const pendingWrite = activityWriteQueue.then(write, write);
  activityWriteQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

async function loadActivity() {
  if (pool) {
    const { rows } = await pool.query(
      `SELECT e.id, COALESCE(u.email, e.actor_email, 'Guest') AS actor, e.action,
              e.entity_type, e.entity_id, e.details, e.created_at
       FROM activity_events e LEFT JOIN users u ON u.id = e.account_id
       ORDER BY e.created_at DESC LIMIT 200`
    );
    return rows.map(row => ({
      id: row.id, actor: row.actor, action: row.action, entityType: row.entity_type,
      entityId: row.entity_id, details: row.details, createdAt: row.created_at
    }));
  }
  let events = [];
  try {
    events = JSON.parse(await fs.readFile(ACTIVITY_FILE, "utf8"));
    if (!Array.isArray(events)) throw new Error("Activity data file must contain an array.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const accounts = await loadAccounts();
  return events.slice(-200).reverse().map(event => ({
    id: event.id || null,
    actor: event.actorEmail || accounts.find(account => account.id === event.accountId)?.email || "Guest",
    action: event.action,
    entityType: event.entityType,
    entityId: event.entityId,
    details: event.details || {},
    createdAt: event.createdAt
  }));
}

let newsletterWriteQueue = Promise.resolve();
async function saveNewsletterEmail(email, accountId = null) {
  if (pool) {
    return withTransaction(async client => {
      const result = await client.query(
        "INSERT INTO newsletter_subscribers (email) VALUES ($1) ON CONFLICT (email) DO NOTHING RETURNING id",
        [email]
      );
      if (!result.rowCount) return false;
      await writeActivity({
        accountId, action: "newsletter.subscribed", entityType: "newsletter", entityId: String(result.rows[0].id), details: {}
      }, client);
      return true;
    });
  }
  const write = async () => {
    let subscribers = [];
    try {
      subscribers = JSON.parse(await fs.readFile(NEWSLETTER_FILE, "utf8"));
      if (!Array.isArray(subscribers)) throw new Error("Newsletter data file must contain an array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (subscribers.some(entry => entry.email === email)) return false;
    const subscriber = { id: randomUUID(), email, subscribedAt: new Date().toISOString() };
    subscribers.push(subscriber);
    const temporaryFile = `${NEWSLETTER_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(subscribers, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, NEWSLETTER_FILE);
    await writeActivity({ accountId, action: "newsletter.subscribed", entityType: "newsletter", entityId: subscriber.id, details: {} });
    return true;
  };
  const pendingWrite = newsletterWriteQueue.then(write, write);
  newsletterWriteQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

let inquiryWriteQueue = Promise.resolve();
async function saveInquiry(inquiry, accountId = null) {
  if (pool) {
    return withTransaction(async client => {
      await client.query(
        `INSERT INTO inquiries (id, account_id, name, email, phone, topic, message, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [inquiry.inquiryId, accountId, inquiry.name, inquiry.email, inquiry.phone, inquiry.topic, inquiry.message, inquiry.createdAt]
      );
      await writeActivity({
        accountId, action: "inquiry.received", entityType: "inquiry", entityId: inquiry.inquiryId, details: { topic: inquiry.topic }
      }, client);
    });
  }
  const write = async () => {
    let inquiries = [];
    try {
      inquiries = JSON.parse(await fs.readFile(INQUIRY_FILE, "utf8"));
      if (!Array.isArray(inquiries)) throw new Error("Inquiry data file must contain an array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    inquiries.push({ ...inquiry, accountId });
    const temporaryFile = `${INQUIRY_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(inquiries, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, INQUIRY_FILE);
    await writeActivity({ accountId, action: "inquiry.received", entityType: "inquiry", entityId: inquiry.inquiryId, details: { topic: inquiry.topic } });
  };
  const pendingWrite = inquiryWriteQueue.then(write, write);
  inquiryWriteQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

function validateRegistration(body) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (name.length < 2 || name.length > 80) return { error: "Enter a name between 2 and 80 characters." };
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Enter a valid email address." };
  if (password.length < 10 || password.length > 128) return { error: "Choose a password between 10 and 128 characters." };
  return { name, email, password };
}

async function loadAccounts() {
  try {
    const accounts = JSON.parse(await fs.readFile(ACCOUNT_FILE, "utf8"));
    if (!Array.isArray(accounts)) throw new Error("Account data file must contain an array.");
    return accounts;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

let accountWriteQueue = Promise.resolve();
async function findAccountByEmail(email) {
  if (pool) {
    const { rows } = await pool.query(
      "SELECT id, name, email, password_salt, password_hash, created_at FROM users WHERE email = $1",
      [email]
    );
    const account = rows[0];
    return account ? {
      id: account.id,
      name: account.name,
      email: account.email,
      salt: account.password_salt,
      passwordHash: account.password_hash,
      createdAt: account.created_at
    } : null;
  }
  return (await loadAccounts()).find(entry => entry.email === email) || null;
}

async function saveNewAccount(account) {
  if (pool) {
    try {
      await withTransaction(async client => {
        await client.query(
          "INSERT INTO users (id, name, email, password_salt, password_hash, created_at) VALUES ($1,$2,$3,$4,$5,$6)",
          [account.id, account.name, account.email, account.salt, account.passwordHash, account.createdAt]
        );
        await writeActivity({
          accountId: account.id, action: "account.registered", entityType: "account", entityId: account.id, details: {}
        }, client);
      });
    } catch (error) {
      if (error.code === "23505") {
        const duplicate = new Error("An account with that email already exists.");
        duplicate.status = 409;
        throw duplicate;
      }
      throw error;
    }
    return;
  }
  const write = async () => {
    const accounts = await loadAccounts();
    if (accounts.some(entry => entry.email === account.email)) {
      const error = new Error("An account with that email already exists.");
      error.status = 409;
      throw error;
    }
    accounts.push(account);
    const temporaryFile = `${ACCOUNT_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(accounts, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, ACCOUNT_FILE);
    await writeActivity({ accountId: account.id, action: "account.registered", entityType: "account", entityId: account.id, details: {} });
  };
  const pendingWrite = accountWriteQueue.then(write, write);
  accountWriteQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

function publicAccount(account) {
  return { id: account.id, name: account.name, email: account.email };
}

function hashSessionToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function createSession(account, action = null) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  if (pool) {
    await withTransaction(async client => {
      await client.query(
        "INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1,$2,$3)",
        [hashSessionToken(token), account.id, expiresAt]
      );
      if (action) {
        await writeActivity({ accountId: account.id, action, entityType: "account", entityId: account.id, details: {} }, client);
      }
    });
  } else {
    sessions.set(token, { account: publicAccount(account), expiresAt: expiresAt.getTime() });
    if (action) await writeActivity({ accountId: account.id, action, entityType: "account", entityId: account.id, details: {} });
  }
  return token;
}

function readSessionToken(request) {
  const cookies = request.headers.cookie;
  if (typeof cookies !== "string") return null;
  const entry = cookies.split(";").map(cookie => cookie.trim()).find(cookie => cookie.startsWith("sillage_session="));
  const token = entry?.slice("sillage_session=".length);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

async function getSession(request) {
  const token = readSessionToken(request);
  if (!token) return null;
  if (pool) {
    const tokenHash = hashSessionToken(token);
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.email, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.account_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash]
    );
    if (!rows[0]) {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1 AND expires_at <= NOW()", [tokenHash]);
      return null;
    }
    return {
      token,
      account: { id: rows[0].id, name: rows[0].name, email: rows[0].email },
      expiresAt: new Date(rows[0].expires_at).getTime()
    };
  }
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

async function deleteSession(token, accountId) {
  if (pool) {
    await withTransaction(async client => {
      await client.query("DELETE FROM sessions WHERE token_hash = $1", [hashSessionToken(token)]);
      await writeActivity({ accountId, action: "account.logout", entityType: "account", entityId: accountId, details: {} }, client);
    });
    return;
  }
  sessions.delete(token);
  await writeActivity({ accountId, action: "account.logout", entityType: "account", entityId: accountId, details: {} });
}

function sessionCookie(token, request, maxAge = SESSION_TTL_SECONDS) {
  const forwardedProtocol = request.headers["x-forwarded-proto"]?.split(",")[0].trim();
  const secure = request.socket.encrypted || forwardedProtocol === "https" ? "; Secure" : "";
  return `sillage_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16 * 1024) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.status = 400;
    throw error;
  }
}

function validateOrder(body) {
  const customer = body && body.customer;
  const items = body && body.items;
  if (!customer || typeof customer !== "object" || Array.isArray(customer)) {
    return { error: "Delivery details are required." };
  }
  const name = typeof customer.name === "string" ? customer.name.trim() : "";
  const email = typeof customer.email === "string" ? customer.email.trim().toLowerCase() : "";
  const phone = typeof customer.phone === "string" ? customer.phone.trim() : "";
  const postalCode = typeof customer.postalCode === "string" ? customer.postalCode.trim() : "";
  const state = typeof customer.state === "string" ? customer.state.trim() : "";
  const address = typeof customer.address === "string" ? customer.address.trim() : "";
  const paymentMethod = typeof body.paymentMethod === "string" ? body.paymentMethod : "";
  if (name.length < 2 || name.length > 100) return { error: "Enter a valid full name." };
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Enter a valid email address." };
  if (!/^\+?[0-9 ()-]{10,16}$/.test(phone)) return { error: "Enter a valid phone number." };
  if (!/^[0-9]{6}$/.test(postalCode)) return { error: "Enter a valid six-digit PIN code." };
  if (!state || state.length > 80) return { error: "Choose a valid state." };
  if (address.length < 8 || address.length > 500) return { error: "Enter a complete delivery address." };
  if (!PAYMENT_METHODS.includes(paymentMethod)) return { error: "Choose a valid payment method." };
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    return { error: "Your bag must contain between 1 and 20 items." };
  }
  const quantities = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10
      || (item.size !== undefined && !["50ml", "100ml"].includes(item.size))) {
      return { error: "One or more bag quantities are invalid." };
    }
    const product = products.find(entry => entry.id === item.id);
    if (!product || !product.stock) return { error: "One or more fragrances are unavailable." };
    const key = `${item.id}:${item.size || "100ml"}`;
    const quantity = (quantities.get(key)?.quantity || 0) + item.quantity;
    if (quantity > 10) return { error: "A maximum of 10 of each fragrance may be ordered." };
    quantities.set(key, { id: item.id, size: item.size || "100ml", quantity });
  }
  const orderItems = [...quantities.values()].map(({ id, size, quantity }) => {
    const product = products.find(entry => entry.id === id);
    const unitPrice = size === "50ml"
      ? Number(product.price50ml || product.variants?.find(item => item.label === "50ml")?.price || (product.hidden ? product.price : Math.round(product.price * 0.72)))
      : Number(product.price100ml || product.price);
    return { id, name: product.name, size, quantity, unitPrice, lineTotal: unitPrice * quantity };
  });
  return {
    order: {
      customer: { name, email, phone, postalCode, state, address },
      items: orderItems,
      paymentMethod,
      subtotal: orderItems.reduce((sum, item) => sum + item.lineTotal, 0),
      total: orderItems.reduce((sum, item) => sum + item.lineTotal, 0)
    }
  };
}

function validateInquiry(body) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
  const topic = typeof body?.topic === "string" ? body.topic : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (name.length < 2 || name.length > 100) return { error: "Enter a name between 2 and 100 characters." };
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: "Enter a valid email address." };
  if (phone && !/^\+?[0-9 ()-]{10,16}$/.test(phone)) return { error: "Enter a valid phone number or leave it blank." };
  if (!INQUIRY_TOPICS.includes(topic)) return { error: "Choose an inquiry topic." };
  if (message.length < 10 || message.length > 2000) return { error: "Write a message between 10 and 2,000 characters." };
  return { inquiry: { inquiryId: `SIL-Q-${randomUUID().slice(0, 8).toUpperCase()}`, createdAt: new Date().toISOString(), name, email, phone, topic, message } };
}

function localAssistantReply(message) {
  const normalized = message.toLowerCase();
  const budgetMatch = normalized.match(/(?:under|below|less than|up to|upto|within|budget(?:\s+of)?|maximum|max|₹|rs\.?|inr)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k)?\b/i);
  const budget = budgetMatch ? Number(budgetMatch[1].replace(/,/g, "")) * (budgetMatch[2] ? 1000 : 1) : null;
  const noteRules = [
    { words: /\b(oud|agarwood)\b/i, tags: ["oud"] },
    { words: /\b(vanilla|sweet|gourmand)\b/i, tags: ["vanilla", "sweet"] },
    { words: /\b(amber|warm|sensual)\b/i, tags: ["amber", "warm"] },
    { words: /\b(floral|flower|rose)\b/i, tags: ["floral", "rose"] },
    { words: /\b(woody|wood|sandalwood)\b/i, tags: ["woody", "sandalwood"] },
    { words: /\b(fresh|citrus|clean)\b/i, tags: ["fresh", "clean"] },
    { words: /\b(spicy|cardamom)\b/i, tags: ["spicy", "cardamom"] },
    { words: /\b(leather|musk)\b/i, tags: ["leather", "musk"] }
  ];
  const occasionRules = [
    { words: /\b(office|work|professional)\b/i, tags: ["office", "clean", "fresh"] },
    { words: /\b(date|evening|night|romantic)\b/i, tags: ["date", "evening", "warm"] },
    { words: /\b(gift|birthday|present|partner)\b/i, tags: ["gift", "discovery"] },
    { words: /\b(travel|holiday|vacation)\b/i, tags: ["travel", "discovery"] },
    { words: /\b(everyday|daily|daytime)\b/i, tags: ["daily", "clean"] },
    { words: /\bsummer\b/i, tags: ["summer", "fresh", "clean"] },
    { words: /\bwinter\b/i, tags: ["winter", "warm", "amber", "woody"] }
  ];
  const interests = [...noteRules, ...occasionRules].filter(rule => rule.words.test(normalized));
  const stock = products.filter(product => !product.hidden && product.stock);
  const inBudget = budget === null ? stock : stock.filter(product => product.price <= budget);
  if (budget !== null && !inBudget.length) {
    const lowest = stock.slice().sort((a, b) => a.price - b.price)[0];
    return `I couldn't find an in-stock fragrance within ${formatInr(budget)}. The most affordable option in our current catalogue is ${lowest.name} by ${lowest.brand} at ${formatInr(lowest.price)}. Would you like suggestions around that price?`;
  }
  if (!interests.length && !budget) {
    return "I can help with notes, occasions, and price. Tell me if you prefer woody, floral, fresh, or warm scents, where you plan to wear it, and your budget in Rs.";
  }
  const tagsById = {
    "oud-wood": ["amber", "warm", "sensual", "date", "evening", "winter"],
    "bleu-de-chanel": ["woody", "aromatic", "fresh", "clean", "office", "daily", "summer"],
    "versace-eros": ["oud", "amber", "warm", "bold", "date", "evening", "winter"],
    "le-labo-santal": ["woody", "sandalwood", "spicy", "cardamom", "leather", "date", "evening"],
    "chanel-no5": ["floral", "rose", "elegant", "gift", "evening"],
    "mancera-discovery": ["discovery", "gift", "travel"],
    "prada-edp": ["woody", "clean", "office", "daily", "fresh"],
    "travel-gift-set": ["discovery", "gift", "travel"],
    "travel-discovery-mini": ["discovery", "gift", "travel", "daily", "summer"]
  };
  const ranked = inBudget.map(product => {
    const tags = tagsById[product.id] || [];
    const score = interests.reduce((total, rule) => total + (rule.tags.some(tag => tags.includes(tag)) ? 3 : 0), 0);
    return { product, score, tags };
  }).sort((a, b) => b.score - a.score || b.product.rating - a.product.rating || a.product.price - b.product.price);
  const suggestions = ranked.slice(0, 3);
  const intro = interests.length
    ? "Based on the notes and occasion you mentioned, these in-stock picks from our catalogue are a good place to start:"
    : `Here are a few in-stock options${budget ? ` within ${formatInr(budget)}` : ""} from our catalogue:`;
  const items = suggestions.map(({ product, tags }) => {
    const matchedTags = interests.flatMap(rule => rule.tags).filter(tag => tags.includes(tag));
    const reason = matchedTags.length ? `A ${[...new Set(matchedTags)].slice(0, 2).join(" and ")} match` : product.note;
    return `${product.brand} ${product.name} — ${formatInr(product.price)}. ${reason}.`;
  });
  return `${intro}\n\n${items.join("\n")}\n\nPrices and availability are from the current store catalogue.`;
}

function formatInr(value) {
  return `Rs. ${Number(value).toLocaleString("en-IN")}`;
}

function redactGeminiSecret(value, apiKey) {
  let text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  for (const secret of [apiKey, encodeURIComponent(apiKey)]) {
    if (secret) text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

function redactGeminiUrl(url) {
  const safeUrl = new URL(url);
  if (safeUrl.searchParams.has("key")) safeUrl.searchParams.set("key", "[REDACTED]");
  return safeUrl.toString();
}

async function readGeminiErrorBody(response, apiKey) {
  let text;
  try {
    text = await response.text();
  } catch (error) {
    return redactGeminiSecret({ message: `Could not read Google error response: ${error.name || "Error"}` }, apiKey);
  }
  try {
    return redactGeminiSecret(JSON.parse(text), apiKey);
  } catch {
    return redactGeminiSecret({ message: text || "Google returned an empty error response." }, apiKey);
  }
}

let writeQueue = Promise.resolve();
async function saveOrder(order, accountId = null) {
  if (pool) {
    await withTransaction(async client => {
      await client.query(
        `INSERT INTO orders (id, customer_name, customer_email, customer_phone, address, items_json, coupon_code, total_amount, status, created_at, account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [order.orderId, order.customer.name, order.customer.email, order.customer.phone, JSON.stringify(order.customer),
          JSON.stringify({ items: order.items, paymentMethod: order.paymentMethod }), order.couponCode || null, order.total, "received", order.createdAt, accountId]
      );
      await writeActivity({
        accountId, action: "order.placed", entityType: "order", entityId: order.orderId,
        details: { total: order.total, itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0) }
      }, client);
    });
    return;
  }
  const write = async () => {
    let orders = [];
    try {
      orders = JSON.parse(await fs.readFile(ORDER_FILE, "utf8"));
      if (!Array.isArray(orders)) throw new Error("Order data file must contain an array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    orders.push({ status: "received", ...order, accountId });
    const temporaryFile = `${ORDER_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(orders, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, ORDER_FILE);
    await writeActivity({
      accountId, action: "order.placed", entityType: "order", entityId: order.orderId,
      details: { total: order.total, itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0) }
    });
  };
  writeQueue = writeQueue.then(write, write);
  return writeQueue;
}

async function updateOrderStatus(orderId, status, actorEmail) {
  if (pool) {
    return withTransaction(async client => {
      const current = await client.query("SELECT status FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      if (!current.rowCount) return false;
      await client.query("UPDATE orders SET status = $2 WHERE id = $1", [orderId, status]);
      await writeActivity({
        actorEmail, action: "order.status_changed", entityType: "order", entityId: orderId,
        details: { from: current.rows[0].status, to: status }
      }, client);
      return true;
    });
  }
  const write = async () => {
    let orders;
    try {
      orders = JSON.parse(await fs.readFile(ORDER_FILE, "utf8"));
      if (!Array.isArray(orders)) throw new Error("Order data file must contain an array.");
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    const order = orders.find(entry => entry.orderId === orderId);
    if (!order) return false;
    const previousStatus = order.status || "received";
    order.status = status;
    const temporaryFile = `${ORDER_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(orders, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, ORDER_FILE);
    await writeActivity({
      actorEmail, action: "order.status_changed", entityType: "order", entityId: orderId,
      details: { from: previousStatus, to: status }
    });
    return true;
  };
  const pendingWrite = writeQueue.then(write, write);
  writeQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

function constantTimeMatches(value, expected) {
  const valueHash = createHash("sha256").update(value).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(valueHash, expectedHash);
}

async function createAdminSession(email) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  if (pool) {
    await withTransaction(async client => {
      await client.query(
        "INSERT INTO sessions (token_hash, admin_email, expires_at) VALUES ($1,$2,$3)",
        [hashSessionToken(token), email, expiresAt]
      );
      await writeActivity({ actorEmail: email, action: "admin.login", entityType: "admin_session", details: {} }, client);
    });
  } else {
    adminSessions.set(token, { email, expiresAt: expiresAt.getTime() });
    await writeActivity({ actorEmail: email, action: "admin.login", entityType: "admin_session", details: {} });
  }
  return token;
}

async function getAdminSession(request) {
  const cookies = request.headers.cookie;
  if (typeof cookies !== "string") return null;
  const entry = cookies.split(";").map(cookie => cookie.trim()).find(cookie => cookie.startsWith("sillage_admin="));
  const token = entry?.slice("sillage_admin=".length);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  if (pool) {
    const tokenHash = hashSessionToken(token);
    const { rows } = await pool.query(
      "SELECT admin_email, expires_at FROM sessions WHERE token_hash = $1 AND admin_email IS NOT NULL AND expires_at > NOW()",
      [tokenHash]
    );
    if (!rows[0]) {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1 AND expires_at <= NOW()", [tokenHash]);
      return null;
    }
    return { token, email: rows[0].admin_email, expiresAt: new Date(rows[0].expires_at).getTime() };
  }
  const session = adminSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    adminSessions.delete(token);
    return null;
  }
  return { token, ...session };
}

async function deleteAdminSession(session) {
  if (pool) {
    await withTransaction(async client => {
      await client.query("DELETE FROM sessions WHERE token_hash = $1", [hashSessionToken(session.token)]);
      await writeActivity({ actorEmail: session.email, action: "admin.logout", entityType: "admin_session", details: {} }, client);
    });
    return;
  }
  adminSessions.delete(session.token);
  await writeActivity({ actorEmail: session.email, action: "admin.logout", entityType: "admin_session", details: {} });
}

function adminSessionCookie(token, request, maxAge = SESSION_TTL_SECONDS) {
  const forwardedProtocol = request.headers["x-forwarded-proto"]?.split(",")[0].trim();
  const secure = request.socket.encrypted || forwardedProtocol === "https" ? "; Secure" : "";
  return `sillage_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`;
}

const app = express();
app.set("trust proxy", 1);
const configuredOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map(origin => origin.trim()).filter(Boolean);
app.use((request, response, next) => {
  const origin = request.headers.origin;
  const sameOrigin = origin && (() => {
    try { return new URL(origin).host === request.headers.host; } catch { return false; }
  })();
  let onRenderOrigin = false;
  if (origin) {
    try { onRenderOrigin = /\.onrender\.com$/i.test(new URL(origin).hostname); } catch { onRenderOrigin = false; }
  }
  const allowed = !origin || sameOrigin || configuredOrigins.includes(origin) || onRenderOrigin;
  if (origin && allowed) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
  if (request.method === "OPTIONS") {
    if (!allowed) return response.status(403).end();
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type");
    return response.status(204).end();
  }
  if (!allowed) return sendJson(response, 403, { error: "This origin is not allowed." });
  next();
});
async function handleRequest(request, response) {
  const pathname = new URL(request.url, `http://${HOST}`).pathname;
  if (request.method === "GET" && pathname === "/admin") {
    try {
      const page = await fs.readFile(path.join(__dirname, "admin.html"));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      });
      return response.end(page);
    } catch (error) {
      console.error("Could not read the admin portal:", error);
      return sendJson(response, 500, { error: "The admin portal could not be loaded." });
    }
  }
  const productPageMatch = pathname.match(/^\/products\/([a-z0-9-]+)$/);
  if (request.method === "GET" && (pathname === "/shop" || productPageMatch)) {
    if (productPageMatch && !products.some(product => product.id === productPageMatch[1] && !product.hidden)) {
      return sendJson(response, 404, { error: "Fragrance not found." });
    }
    const file = pathname === "/shop" ? "shop.html" : "product.html";
    try {
      const page = await fs.readFile(path.join(__dirname, file));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      });
      return response.end(page);
    } catch (error) {
      console.error("Could not read the storefront page:", error);
      return sendJson(response, 500, { error: "The storefront page could not be loaded." });
    }
  }
  if (pathname.startsWith("/api/admin/")) {
    if (request.method === "POST" && pathname === "/api/admin/login") {
      if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 16) {
        return sendJson(response, 503, { error: "Admin access is not configured. Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least 16 characters." });
      }
      const now = Date.now();
      const client = request.socket.remoteAddress || "unknown";
      const attempts = adminLoginAttempts.get(client);
      if (attempts && attempts.resetAt > now && attempts.count >= 8) {
        return sendJson(response, 429, { error: "Too many sign-in attempts. Please wait 15 minutes and try again." });
      }
      try {
        if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
          return sendJson(response, 415, { error: "Content-Type must be application/json." });
        }
        const body = await readJson(request);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        const valid = constantTimeMatches(email, process.env.ADMIN_EMAIL.trim().toLowerCase())
          & constantTimeMatches(password, process.env.ADMIN_PASSWORD);
        if (!valid) {
          const current = attempts && attempts.resetAt > now ? attempts : { count: 0, resetAt: now + 15 * 60 * 1000 };
          current.count += 1;
          adminLoginAttempts.set(client, current);
          return sendJson(response, 401, { error: "Email or password is incorrect." });
        }
        adminLoginAttempts.delete(client);
        const token = await createAdminSession(email);
        return sendJson(response, 200, { admin: { email } }, { "Set-Cookie": adminSessionCookie(token, request) });
      } catch (error) {
        console.error("Could not process admin sign-in:", error);
        return sendJson(response, error.status || 500, { error: error.status ? error.message : "Admin sign-in could not be completed. Please try again." });
      }
    }
    const session = await getAdminSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to the admin portal." });
    if (request.method === "GET" && pathname === "/api/admin/session") {
      return sendJson(response, 200, { admin: { email: session.email } });
    }
    if (request.method === "POST" && pathname === "/api/admin/logout") {
      await deleteAdminSession(session);
      return sendJson(response, 200, { message: "Signed out." }, { "Set-Cookie": adminSessionCookie("", request, 0) });
    }
    if (request.method === "GET" && pathname === "/api/admin/orders") {
      try {
        if (pool) {
          const result = await pool.query("SELECT * FROM orders ORDER BY created_at DESC");
          return sendJson(response, 200, { orders: result.rows.map(orderFromRow) });
        }
        const orders = JSON.parse(await fs.readFile(ORDER_FILE, "utf8"));
        if (!Array.isArray(orders)) throw new Error("Order data file must contain an array.");
        return sendJson(response, 200, { orders: orders.slice().reverse() });
      } catch (error) {
        if (error.code === "ENOENT") return sendJson(response, 200, { orders: [] });
        console.error("Could not load admin orders:", error);
        return sendJson(response, 500, { error: "Orders could not be loaded." });
      }
    }
    if (request.method === "GET" && pathname === "/api/admin/inquiries") {
      try {
        if (pool) {
          const result = await pool.query("SELECT * FROM inquiries ORDER BY created_at DESC");
          return sendJson(response, 200, { inquiries: result.rows.map(row => ({
            inquiryId: row.id, createdAt: row.created_at, name: row.name, email: row.email,
            phone: row.phone, topic: row.topic, message: row.message
          })) });
        }
        const inquiries = JSON.parse(await fs.readFile(INQUIRY_FILE, "utf8"));
        if (!Array.isArray(inquiries)) throw new Error("Inquiry data file must contain an array.");
        return sendJson(response, 200, { inquiries: inquiries.slice().reverse() });
      } catch (error) {
        if (error.code === "ENOENT") return sendJson(response, 200, { inquiries: [] });
        console.error("Could not load admin inquiries:", error);
        return sendJson(response, 500, { error: "Inquiries could not be loaded." });
      }
    }
    if (request.method === "GET" && pathname === "/api/admin/activity") {
      try {
        return sendJson(response, 200, { events: await loadActivity() });
      } catch (error) {
        console.error("Could not load activity history:", error);
        return sendJson(response, 500, { error: "Activity history could not be loaded." });
      }
    }
    const orderMatch = pathname.match(/^\/api\/admin\/orders\/(SIL-[A-Z0-9-]+)$/);
    if (request.method === "PATCH" && orderMatch) {
      try {
        if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
          return sendJson(response, 415, { error: "Content-Type must be application/json." });
        }
        const body = await readJson(request);
        if (!ORDER_STATUSES.includes(body?.status)) return sendJson(response, 400, { error: "Choose a valid order status." });
        const updated = await updateOrderStatus(orderMatch[1], body.status, session.email);
        if (!updated) return sendJson(response, 404, { error: "Order not found." });
        return sendJson(response, 200, { orderId: orderMatch[1], status: body.status });
      } catch (error) {
        console.error("Could not update order status:", error);
        return sendJson(response, error.status || 500, { error: error.status ? error.message : "Order status could not be updated." });
      }
    }
    if (pathname === "/api/admin/products" && request.method === "GET") {
      return sendJson(response, 200, { storage: pool ? "postgres" : "json", products: products.map(product => ({
        id: product.id, name: product.name, brand: product.brand, category: product.category, notes: product.note,
        price_50ml: product.price50ml || Math.round(product.price * .72), price_100ml: product.price100ml || product.price, stock: product.stockCount ?? Number(Boolean(product.stock)),
        rating: product.rating, discount_pct: product.discount_pct || 0, image_url: product.image
      })) });
    }
    const productMatch = pathname.match(/^\/api\/admin\/products\/([a-z0-9-]+)$/);
    if ((pathname === "/api/admin/products" && request.method === "POST") || (productMatch && ["PUT", "DELETE"].includes(request.method))) {
      if (!pool) return sendJson(response, 503, { error: "Product management requires DATABASE_URL." });
      try {
        if (request.method === "DELETE") {
          const removed = await withTransaction(async client => {
            const result = await client.query("DELETE FROM products WHERE id = $1", [productMatch[1]]);
            if (!result.rowCount) return false;
            await writeActivity({
              actorEmail: session.email, action: "product.deleted", entityType: "product", entityId: productMatch[1], details: {}
            }, client);
            return true;
          });
          if (!removed) return sendJson(response, 404, { error: "Product not found." });
        } else {
          if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) return sendJson(response, 415, { error: "Content-Type must be application/json." });
          const body = await readJson(request);
          const result = validateProduct(body);
          if (result.error) return sendJson(response, 400, { error: result.error });
          if (productMatch && result.product.id !== productMatch[1]) return sendJson(response, 400, { error: "Product ID cannot be changed." });
          if (request.method === "PUT") {
            const updated = await withTransaction(async client => {
              const saved = await client.query(
                `UPDATE products SET name=$2, brand=$3, category=$4, notes=$5, price_50ml=$6, price_100ml=$7,
                 stock=$8, rating=$9, discount_pct=$10, image_url=$11 WHERE id=$1`,
                [result.product.id, result.product.name, result.product.brand, result.product.category, result.product.notes,
                  result.product.price50ml, result.product.price100ml, result.product.stock, result.product.rating,
                  result.product.discountPct, result.product.imageUrl]
              );
              if (!saved.rowCount) return false;
              await writeActivity({
                actorEmail: session.email, action: "product.updated", entityType: "product", entityId: result.product.id,
                details: { name: result.product.name }
              }, client);
              return true;
            });
            if (!updated) return sendJson(response, 404, { error: "Product not found." });
          } else {
            await withTransaction(async client => {
              await client.query(
                `INSERT INTO products (id,name,brand,category,notes,price_50ml,price_100ml,stock,rating,discount_pct,image_url)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [result.product.id, result.product.name, result.product.brand, result.product.category, result.product.notes,
                  result.product.price50ml, result.product.price100ml, result.product.stock, result.product.rating,
                  result.product.discountPct, result.product.imageUrl]
              );
              await writeActivity({
                actorEmail: session.email, action: "product.created", entityType: "product", entityId: result.product.id,
                details: { name: result.product.name }
              }, client);
            });
          }
        }
        await refreshProducts();
        return sendJson(response, request.method === "POST" ? 201 : 200, { products: products.length });
      } catch (error) {
        console.error("Could not save product:", error);
        return sendJson(response, error.status || 500, { error: error.status ? error.message : "Product could not be saved." });
      }
    }
    return sendJson(response, 404, { error: "Not found." });
  }
  if (request.method === "POST" && pathname === "/api/assistant") {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readJson(request);
      const message = typeof body?.message === "string" ? body.message.trim() : "";
      if (!message || message.length > 1000) return sendJson(response, 400, { error: "Enter a message of up to 1,000 characters." });
      const geminiApiKey = (process.env.GEMINI_API_KEY || "").trim();
      const openAiApiKey = (process.env.OPENAI_API_KEY || "").trim();
      if (!geminiApiKey && !openAiApiKey) {
        return sendJson(response, 200, { reply: localAssistantReply(message), source: "catalogue" });
      }
      const catalogue = products.filter(product => !product.hidden).map(({ name, brand, note, category, price }) => ({ name, brand, note, category, price }));
      const history = Array.isArray(body?.history) ? body.history.slice(-8).filter(entry =>
        entry && ["user", "assistant"].includes(entry.role) && typeof entry.content === "string" && entry.content.length <= 1000
      ).map(({ role, content }) => ({ role, content })) : [];
      const systemPrompt = `You are Sillage fragrance concierge. Recommend only from this catalogue with INR prices: ${JSON.stringify(catalogue)}. Be concise; ask one brief question if needed. Never claim to place orders or access accounts.`;
      const geminiContents = [
        ...history.map(({ role, content }) => ({
          role: role === "assistant" ? "model" : "user",
          parts: [{ text: content }]
        })),
        { role: "user", parts: [{ text: message }] }
      ];
      const catalogueFallback = () => sendJson(response, 200, { reply: localAssistantReply(message), source: "catalogue_fallback" });
      if (geminiApiKey) {
        for (const model of GEMINI_MODEL_FALLBACK_ORDER) {
          const providerUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiApiKey)}`;
          const safeUrl = redactGeminiUrl(providerUrl);
          try {
            const providerResponse = await fetch(providerUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: geminiContents,
                generationConfig: { maxOutputTokens: 300 }
              }),
              signal: AbortSignal.timeout(20000)
            });
            if (!providerResponse.ok) {
              const errorDetails = await readGeminiErrorBody(providerResponse, geminiApiKey);
              console.error(`Gemini request failed HTTP ${providerResponse.status}; URL=${safeUrl}; Google error=${errorDetails}`);
              if (providerResponse.status === 404) continue;
              return catalogueFallback();
            }
            const result = await providerResponse.json();
            const reply = result.candidates?.[0]?.content?.parts
              ?.filter(part => typeof part.text === "string")
              .map(part => part.text)
              .join("")
              .trim();
            if (typeof reply !== "string" || !reply) {
              const responseDetails = redactGeminiSecret(result, geminiApiKey);
              console.error(`Gemini returned no usable reply; URL=${safeUrl}; Google response=${responseDetails}`);
              return catalogueFallback();
            }
            return sendJson(response, 200, { reply, source: "gemini" });
          } catch (error) {
            const errorDetails = redactGeminiSecret({ name: error.name || "Error", message: error.message || "Request failed." }, geminiApiKey);
            console.error(`Gemini request failed; URL=${safeUrl}; error=${errorDetails}`);
            return catalogueFallback();
          }
        }
        return catalogueFallback();
      }

      const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
      const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
      try {
        const providerResponse = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${openAiApiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [
              { role: "system", content: systemPrompt },
              ...history,
              { role: "user", content: message }
            ],
            max_tokens: 300
          }),
          signal: AbortSignal.timeout(20000)
        });
        if (!providerResponse.ok) {
          console.warn(`OpenAI assistant returned HTTP ${providerResponse.status}; using catalogue fallback.`);
          return catalogueFallback();
        }
        const result = await providerResponse.json();
        const reply = result.choices?.[0]?.message?.content;
        if (typeof reply !== "string" || !reply.trim()) {
          console.warn("OpenAI assistant returned no usable reply; using catalogue fallback.");
          return catalogueFallback();
        }
        return sendJson(response, 200, { reply: reply.trim(), source: "openai" });
      } catch (error) {
        console.error("OpenAI assistant request failed; using catalogue fallback:", error.name || "Error");
        return catalogueFallback();
      }
    } catch (error) {
      console.error("Could not process fragrance assistant request:", error);
      return sendJson(response, error.status || 502, { error: error.status ? error.message : "The fragrance assistant could not respond right now. Please try again shortly." });
    }
  }
  if (request.method === "GET" && pathname === "/api/products") {
    return sendJson(response, 200, products);
  }
  if (request.method === "POST" && pathname === "/api/coupons/validate") {
    try {
      const body = await readJson(request);
      const code = typeof body?.code === "string" ? body.code.trim().toUpperCase() : "";
      const subtotal = Number(body?.subtotal);
      if (!code || !Number.isFinite(subtotal) || subtotal < 0) return sendJson(response, 400, { error: "Enter a valid coupon and order subtotal." });
      let coupon;
      if (pool) {
        const result = await pool.query("SELECT code, discount_pct, min_order_value FROM coupons WHERE code=$1 AND active=TRUE", [code]);
        coupon = result.rows[0];
      } else if (code === "SILLAGE10") coupon = { code, discount_pct: 10, min_order_value: 0 };
      if (!coupon) return sendJson(response, 400, { error: "That coupon code is not valid." });
      if (subtotal < Number(coupon.min_order_value)) return sendJson(response, 400, { error: `This code requires a minimum order of ${formatInr(coupon.min_order_value)}.` });
      return sendJson(response, 200, { code: coupon.code, discountPct: Number(coupon.discount_pct), discount: Math.round(subtotal * Number(coupon.discount_pct) / 100) });
    } catch (error) {
      console.error("Could not validate coupon:", error);
      return sendJson(response, error.status || 500, { error: "Coupon validation could not be completed." });
    }
  }
  if (request.method === "POST" && pathname === "/api/newsletter") {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readJson(request);
      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return sendJson(response, 400, { error: "Enter a valid email address." });
      }
      const session = await getSession(request);
      const added = await saveNewsletterEmail(email, session?.account.id || null);
      return sendJson(response, 200, { message: added ? "You’re on the list. Look out for a note from us." : "You’re already on the list. Thank you for being here." });
    } catch (error) {
      console.error("Could not save newsletter subscription:", error);
      return sendJson(response, error.status || 500, { error: error.status ? error.message : "Newsletter sign-up could not be completed. Please try again." });
    }
  }
  if (request.method === "POST" && pathname === "/api/inquiries") {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readJson(request);
      const result = validateInquiry(body);
      if (result.error) return sendJson(response, 400, { error: result.error });
      const session = await getSession(request);
      await saveInquiry(result.inquiry, session?.account.id || null);
      return sendJson(response, 201, { inquiryId: result.inquiry.inquiryId });
    } catch (error) {
      console.error("Could not save customer inquiry:", error);
      return sendJson(response, error.status || 500, { error: error.status ? error.message : "Your inquiry could not be saved. Please try again." });
    }
  }
  if (request.method === "POST" && (pathname === "/api/account/register" || pathname === "/api/account/login")) {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readJson(request);
      if (pathname === "/api/account/register") {
        const result = validateRegistration(body);
        if (result.error) return sendJson(response, 400, { error: result.error });
        const salt = randomBytes(16).toString("hex");
        const passwordHash = (await scrypt(result.password, salt, 64)).toString("hex");
        const account = { id: randomUUID(), name: result.name, email: result.email, salt, passwordHash, createdAt: new Date().toISOString() };
        await saveNewAccount(account);
        const token = await createSession(account);
        return sendJson(response, 201, { user: publicAccount(account) }, { "Set-Cookie": sessionCookie(token, request) });
      }

      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      if (!email || email.length > 254 || !password || password.length > 128) {
        return sendJson(response, 401, { error: "Email or password is incorrect." });
      }
      const account = await findAccountByEmail(email);
      const salt = account?.salt || "sillage-invalid-account";
      const expected = account ? Buffer.from(account.passwordHash, "hex") : Buffer.alloc(64);
      const candidate = await scrypt(password, salt, 64);
      const valid = expected.length === candidate.length && timingSafeEqual(candidate, expected);
      if (!account || !valid) return sendJson(response, 401, { error: "Email or password is incorrect." });
      const token = await createSession(account, "account.login");
      return sendJson(response, 200, { user: publicAccount(account) }, { "Set-Cookie": sessionCookie(token, request) });
    } catch (error) {
      console.error("Could not process account request:", error);
      return sendJson(response, error.status || 500, { error: error.status ? error.message : "The account request could not be completed. Please try again." });
    }
  }
  if (request.method === "GET" && pathname === "/api/account/me") {
    const session = await getSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to view your account." });
    return sendJson(response, 200, { user: session.account });
  }
  if (request.method === "GET" && pathname === "/api/account/orders") {
    const session = await getSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to view your order history." });
    try {
      return sendJson(response, 200, { orders: await loadAccountOrders(session.account.id) });
    } catch (error) {
      console.error("Could not load customer order history:", error);
      return sendJson(response, 500, { error: "Your order history could not be loaded." });
    }
  }
  if (request.method === "POST" && pathname === "/api/account/logout") {
    const session = await getSession(request);
    if (session) await deleteSession(session.token, session.account.id);
    return sendJson(response, 200, { message: "Signed out." }, { "Set-Cookie": sessionCookie("", request, 0) });
  }
  if (request.method === "POST" && pathname === "/api/orders") {
    if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
      return sendJson(response, 415, { error: "Content-Type must be application/json." });
    }
    try {
      const body = await readJson(request);
      const result = validateOrder(body);
      if (result.error) return sendJson(response, 400, { error: result.error });
      let couponCode = null;
      let discount = 0;
      if (body.couponCode) {
        const code = typeof body.couponCode === "string" ? body.couponCode.trim().toUpperCase() : "";
        let coupon;
        if (pool) {
          const couponResult = await pool.query("SELECT code, discount_pct, min_order_value FROM coupons WHERE code=$1 AND active=TRUE", [code]);
          coupon = couponResult.rows[0];
        } else if (code === "SILLAGE10") coupon = { code, discount_pct: 10, min_order_value: 0 };
        if (!coupon || result.order.subtotal < Number(coupon.min_order_value)) return sendJson(response, 400, { error: "The coupon is invalid or does not meet its minimum order value." });
        couponCode = coupon.code;
        discount = Math.round(result.order.subtotal * Number(coupon.discount_pct) / 100);
      }
      const order = { orderId: `SIL-${randomUUID().slice(0, 8).toUpperCase()}`, createdAt: new Date().toISOString(), couponCode, discount, ...result.order };
      order.total = order.subtotal - discount;
      const session = await getSession(request);
      await saveOrder(order, session?.account.id || null);
      return sendJson(response, 201, { orderId: order.orderId, total: order.total, subtotal: order.subtotal, discount, paymentMethod: order.paymentMethod });
    } catch (error) {
      console.error("Could not place order:", error);
      return sendJson(response, error.status || 500, { error: error.status ? error.message : "The order could not be saved. Please try again." });
    }
  }
  const imageMatch = request.method === "GET" && pathname.match(/^\/images\/([a-z-]+\.jpg)$/);
  if (imageMatch) {
    try {
      const image = await fs.readFile(path.join(__dirname, "images", imageMatch[1]));
      response.writeHead(200, {
        "Content-Type": "image/jpeg",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff"
      });
      return response.end(image);
    } catch (error) {
      if (error.code === "ENOENT") return sendJson(response, 404, { error: "Image not found." });
      console.error("Could not read storefront image:", error);
      return sendJson(response, 500, { error: "The storefront image could not be loaded." });
    }
  }
  if (request.method === "GET" && (pathname === "/" || pathname === "/cloud.html")) {
    try {
      const page = await fs.readFile(path.join(__dirname, "cloud.html"));
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin"
      });
      return response.end(page);
    } catch (error) {
      console.error("Could not read storefront page:", error);
      return sendJson(response, 500, { error: "The storefront page could not be loaded." });
    }
  }
  return sendJson(response, 404, { error: "Not found." });
}
app.use((request, response, next) => {
  handleRequest(request, response).catch(next);
});
app.use((error, request, response, next) => {
  console.error("Unhandled request error:", error);
  if (response.headersSent) return next(error);
  return sendJson(response, error.status || 500, { error: "The request could not be completed." });
});

async function startServer() {
  try {
    await initializeDatabase();
    const server = app.listen(PORT, HOST, () => {
      console.log(`Sillage storefront running at http://${HOST}:${PORT}${pool ? " with PostgreSQL" : " with local JSON storage"}`);
    });
    server.on("error", error => {
      console.error("Store server failed:", error);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error("Could not initialize PostgreSQL:", error);
    process.exitCode = 1;
  }
}
startServer();
