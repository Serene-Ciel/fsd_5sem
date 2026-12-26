"use strict";

const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, randomBytes, scrypt: deriveKey, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT) || 3000;
const ORDER_FILE = path.join(__dirname, "orders.json");
const ACCOUNT_FILE = path.join(__dirname, "accounts.json");
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const scrypt = promisify(deriveKey);
const sessions = new Map();
const products = [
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

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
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
async function saveNewAccount(account) {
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
  };
  const pendingWrite = accountWriteQueue.then(write, write);
  accountWriteQueue = pendingWrite.catch(() => {});
  return pendingWrite;
}

function publicAccount(account) {
  return { id: account.id, name: account.name, email: account.email };
}

function createSession(account) {
  const token = randomBytes(32).toString("base64url");
  sessions.set(token, { account: publicAccount(account), expiresAt: Date.now() + SESSION_TTL_SECONDS * 1000 });
  return token;
}

function readSessionToken(request) {
  const cookies = request.headers.cookie;
  if (typeof cookies !== "string") return null;
  const entry = cookies.split(";").map(cookie => cookie.trim()).find(cookie => cookie.startsWith("sillage_session="));
  const token = entry?.slice("sillage_session=".length);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function getSession(request) {
  const token = readSessionToken(request);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function sessionCookie(token, request, maxAge = SESSION_TTL_SECONDS) {
  const secure = request.socket.encrypted ? "; Secure" : "";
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
  const phone = typeof customer.phone === "string" ? customer.phone.trim() : "";
  const postalCode = typeof customer.postalCode === "string" ? customer.postalCode.trim() : "";
  const state = typeof customer.state === "string" ? customer.state.trim() : "";
  const address = typeof customer.address === "string" ? customer.address.trim() : "";
  if (name.length < 2 || name.length > 100) return { error: "Enter a valid full name." };
  if (!/^\+?[0-9 ()-]{10,16}$/.test(phone)) return { error: "Enter a valid phone number." };
  if (!/^[0-9]{6}$/.test(postalCode)) return { error: "Enter a valid six-digit PIN code." };
  if (!state || state.length > 80) return { error: "Choose a valid state." };
  if (address.length < 8 || address.length > 500) return { error: "Enter a complete delivery address." };
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    return { error: "Your bag must contain between 1 and 20 items." };
  }
  const quantities = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== "string" || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 10) {
      return { error: "One or more bag quantities are invalid." };
    }
    const product = products.find(entry => entry.id === item.id);
    if (!product || !product.stock) return { error: "One or more fragrances are unavailable." };
    const quantity = (quantities.get(item.id) || 0) + item.quantity;
    if (quantity > 10) return { error: "A maximum of 10 of each fragrance may be ordered." };
    quantities.set(item.id, quantity);
  }
  const orderItems = [...quantities].map(([id, quantity]) => {
    const product = products.find(entry => entry.id === id);
    return { id, name: product.name, quantity, unitPrice: product.price, lineTotal: product.price * quantity };
  });
  return {
    order: {
      customer: { name, phone, postalCode, state, address },
      items: orderItems,
      total: orderItems.reduce((sum, item) => sum + item.lineTotal, 0)
    }
  };
}

let writeQueue = Promise.resolve();
async function saveOrder(order) {
  const write = async () => {
    let orders = [];
    try {
      orders = JSON.parse(await fs.readFile(ORDER_FILE, "utf8"));
      if (!Array.isArray(orders)) throw new Error("Order data file must contain an array.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    orders.push(order);
    const temporaryFile = `${ORDER_FILE}.${process.pid}.tmp`;
    await fs.writeFile(temporaryFile, JSON.stringify(orders, null, 2), { mode: 0o600 });
    await fs.rename(temporaryFile, ORDER_FILE);
  };
  writeQueue = writeQueue.then(write, write);
  return writeQueue;
}

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, `http://${HOST}`).pathname;
  if (request.method === "GET" && pathname === "/api/products") {
    return sendJson(response, 200, products);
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
        const token = createSession(account);
        return sendJson(response, 201, { user: publicAccount(account) }, { "Set-Cookie": sessionCookie(token, request) });
      }

      const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body?.password === "string" ? body.password : "";
      if (!email || email.length > 254 || !password || password.length > 128) {
        return sendJson(response, 401, { error: "Email or password is incorrect." });
      }
      const accounts = await loadAccounts();
      const account = accounts.find(entry => entry.email === email);
      const salt = account?.salt || "sillage-invalid-account";
      const expected = account ? Buffer.from(account.passwordHash, "hex") : Buffer.alloc(64);
      const candidate = await scrypt(password, salt, 64);
      const valid = expected.length === candidate.length && timingSafeEqual(candidate, expected);
      if (!account || !valid) return sendJson(response, 401, { error: "Email or password is incorrect." });
      const token = createSession(account);
      return sendJson(response, 200, { user: publicAccount(account) }, { "Set-Cookie": sessionCookie(token, request) });
    } catch (error) {
      console.error("Could not process account request:", error);
      return sendJson(response, error.status || 500, { error: error.status ? error.message : "The account request could not be completed. Please try again." });
    }
  }
  if (request.method === "GET" && pathname === "/api/account/me") {
    const session = getSession(request);
    if (!session) return sendJson(response, 401, { error: "Sign in to view your account." });
    return sendJson(response, 200, { user: session.account });
  }
  if (request.method === "POST" && pathname === "/api/account/logout") {
    const session = getSession(request);
    if (session) sessions.delete(session.token);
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
      const order = { orderId: `SIL-${randomUUID().slice(0, 8).toUpperCase()}`, createdAt: new Date().toISOString(), ...result.order };
      await saveOrder(order);
      return sendJson(response, 201, { orderId: order.orderId, total: order.total });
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
});

server.listen(PORT, HOST, () => {
  console.log(`Sillage demo store running at http://${HOST}:${PORT}`);
});

server.on("error", error => {
  console.error("Store server failed:", error);
  process.exitCode = 1;
});
