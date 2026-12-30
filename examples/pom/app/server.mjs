// Ember & Oak, the demo shop: sign in, products, cart, coupon and a pretend payment, served offline. No dependencies.
// Photos in ./images are from Unsplash (see images/README.md).
//
//   node app/server.mjs                 the healthy shop
//   node app/server.mjs --bug=<name>    the same shop with one planted bug, to demonstrate failures:
//     renamed    the "Continue shopping" link is renamed (a locator problem: healing can fix the test)
//     message    the cart message is reworded (a failed assertion: never healed)
//     delivery   an order of exactly $40 gets free delivery (an off-by-one at the limit)
//     discount   the coupon is shown but not subtracted from the total
//
// The tests rely on these texts: the fields "Email" and "Password", the button "Log in", the links
// "Add <product>" and "Continue shopping", the buttons "Increase/Decrease/Remove <product>" and "Apply",
// the coupon and payment fields, and the messages of the cart and payment pages. The sign-in page
// deliberately never names a product, so a failed login cannot pass a check for one.
//
// The same shop is also a JSON API under /api (described in openapi.yaml). It uses the same cookies as the
// pages, so a test can fill the cart through the API and check it in the browser.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const PORT = 4817;
// The session cookie of a signed-in customer. Tests keep it in API_KEY, whose value is masked in what an LLM
// reads, so it must not be a word that appears anywhere else.
const SESSION = 'ember-session-7f3a';
const MAX_QUANTITY = 10;
const DELIVERY_FEE = 5;
const FREE_DELIVERY_OVER = 40;
const COUPONS = { WELCOME10: 10 }; // code -> percent off the items

const BUGS = ['renamed', 'message', 'delivery', 'discount'];
const BUG = process.argv.find((a) => a.startsWith('--bug='))?.slice('--bug='.length);
if (BUG !== undefined && !BUGS.includes(BUG)) {
  console.error(`Unknown bug "${BUG}". Use one of: ${BUGS.join(', ')}`);
  process.exit(1);
}

const PRODUCTS = [
  { name: 'Coffee', image: 'coffee', price: 18, tag: 'Bestseller', note: 'House blend with notes of cocoa, hazelnut and brown sugar.' },
  { name: 'Tea', image: 'tea', price: 12, tag: 'Classic', note: 'A bright, malty black leaf from a single highland garden.' },
  { name: 'Espresso', image: 'espresso', price: 16, tag: 'Intense', note: 'Dense and syrupy, with a long dark chocolate finish.' },
  { name: 'Cold Brew', image: 'cold', price: 14, tag: 'Summer', note: 'Slow-dripped for 18 hours. Smooth, sweet and never bitter.' },
  { name: 'Matcha Latte', image: 'matcha', price: 15, tag: 'New', note: 'Ceremonial grade matcha whisked into velvet milk.' },
  { name: 'Butter Croissant', image: 'pastry', price: 9, tag: 'Baked daily', note: '27 flaky layers, out of the oven every morning.' },
];

const escape = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const CSS = `
:root {
  --bg: #f7f2ea; --card: #fffdf9; --ink: #231a14; --muted: #7a6a5d; --line: #e8ddcf;
  --accent: #b4622c; --accent-dark: #8f4a1e; --dark: #1c130e;
  --serif: "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; -webkit-font-smoothing: antialiased; }
h1, h2, h3, .brand { font-family: var(--serif); font-weight: 600; letter-spacing: -0.01em; }
a { color: inherit; text-decoration: none; }
:focus-visible { outline: 3px solid #e6a15f; outline-offset: 3px; }
.eyebrow { font-size: .74rem; font-weight: 700; letter-spacing: .22em; text-transform: uppercase; color: var(--accent); }
.brand { display: inline-flex; align-items: center; gap: .6rem; font-size: 1.35rem; }
.brand svg { width: 2rem; height: 2rem; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: .55rem; border: 0; cursor: pointer; font: inherit; font-weight: 600;
  padding: .85rem 1.5rem; border-radius: 999px; background: var(--accent); color: #fff; transition: background .2s, transform .2s, box-shadow .2s; }
.button:hover { background: var(--accent-dark); transform: translateY(-1px); box-shadow: 0 10px 22px -10px rgba(143, 74, 30, .8); }

/* Sign in */
.login { min-height: 100vh; display: grid; grid-template-columns: 1.15fr 1fr; }
.login-photo { position: relative; background: var(--dark) url(/images/cafe.jpg) 70% center / cover; color: #fff; display: flex; flex-direction: column; justify-content: space-between; padding: 3rem; }
.login-photo::before { content: ""; position: absolute; inset: 0; background: linear-gradient(160deg, rgba(28, 19, 14, .75), rgba(28, 19, 14, .15) 45%, rgba(28, 19, 14, .9)); }
.login-photo > * { position: relative; }
.login-photo h2 { font-size: clamp(2rem, 3.4vw, 3.2rem); line-height: 1.12; max-width: 14ch; margin-bottom: 1rem; }
.login-photo p { color: #e9ddd1; max-width: 38ch; }
.login-form { display: flex; align-items: center; justify-content: center; padding: 3rem 1.5rem; }
.login-form > div { width: min(24rem, 100%); }
.login-form h1 { font-size: 2.6rem; margin: .4rem 0 .3rem; }
.login-form .sub { color: var(--muted); margin-bottom: 2rem; }
label { display: block; font-weight: 600; font-size: .9rem; margin-bottom: 1.15rem; }
input { display: block; width: 100%; margin-top: .4rem; padding: .85rem 1rem; font: inherit; background: var(--card); color: var(--ink); border: 1.5px solid var(--line); border-radius: .8rem; transition: border-color .2s, box-shadow .2s; }
input:focus { outline: 0; border-color: var(--accent); box-shadow: 0 0 0 4px rgba(180, 98, 44, .16); }
.login-form .button { width: 100%; margin-top: .6rem; padding: 1rem; }
.alert { background: #fdecea; color: #a1261b; border: 1px solid #f5c6c0; border-radius: .8rem; padding: .8rem 1rem; margin-bottom: 1.25rem; font-weight: 600; }
.hint { margin-top: 1.5rem; padding: .8rem 1rem; border: 1px dashed var(--line); border-radius: .8rem; font-size: .85rem; color: var(--muted); text-align: center; }
code { background: #efe6da; padding: .1rem .4rem; border-radius: .35rem; color: var(--ink); }

/* Shop */
header.top { position: sticky; top: 0; z-index: 10; background: rgba(247, 242, 234, .88); backdrop-filter: blur(12px); border-bottom: 1px solid var(--line); }
.bar { max-width: 76rem; margin: 0 auto; padding: 1rem 1.5rem; display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
nav { display: flex; align-items: center; gap: 1.75rem; font-weight: 600; font-size: .95rem; }
nav a:hover { color: var(--accent); }
.cart-link { display: inline-flex; align-items: center; gap: .5rem; padding: .5rem 1rem; border: 1.5px solid var(--line); border-radius: 999px; background: var(--card); }
.badge { min-width: 1.35rem; height: 1.35rem; border-radius: 999px; background: var(--accent); color: #fff; font-size: .75rem; display: inline-flex; align-items: center; justify-content: center; }
main { max-width: 76rem; margin: 0 auto; padding: 1.75rem 1.5rem 4rem; }
.hero { position: relative; overflow: hidden; border-radius: 1.75rem; min-height: 24rem; display: flex; align-items: center; padding: clamp(1.75rem, 5vw, 4rem); color: #fff; background: var(--dark) url(/images/hero.jpg) center / cover; }
.hero::before { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, rgba(28, 19, 14, .93), rgba(28, 19, 14, .55) 50%, rgba(28, 19, 14, .05)); }
.hero > div { position: relative; max-width: 30rem; animation: rise .6s ease-out both; }
.hero h2 { font-size: clamp(2.1rem, 4.4vw, 3.5rem); line-height: 1.08; margin: .6rem 0 1rem; }
.hero p { color: #eaded2; margin-bottom: 1.6rem; }
.hero .eyebrow { color: #f0b27a; }
.perks { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin: 1.25rem 0 3rem; }
.perks div { background: var(--card); border: 1px solid var(--line); border-radius: 1rem; padding: 1rem 1.25rem; font-size: .9rem; color: var(--muted); }
.perks strong { display: block; color: var(--ink); font-size: 1rem; }
.section-title { display: flex; align-items: end; justify-content: space-between; margin-bottom: 1.5rem; scroll-margin-top: 6rem; }
h1 { font-size: 2.4rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(19rem, 1fr)); gap: 1.5rem; list-style: none; }
.product { background: var(--card); border: 1px solid var(--line); border-radius: 1.35rem; overflow: hidden; display: flex; flex-direction: column; transition: transform .25s, box-shadow .25s; }
.product:hover { transform: translateY(-5px); box-shadow: 0 26px 44px -28px rgba(60, 35, 18, .55); }
.shot { position: relative; height: 15rem; overflow: hidden; background: #e9dfd2; }
.shot img { width: 100%; height: 100%; object-fit: cover; transition: transform .6s; }
.product:hover .shot img { transform: scale(1.07); }
.tag { position: absolute; top: .9rem; inset-inline-start: .9rem; background: rgba(255, 253, 249, .93); border-radius: 999px; padding: .25rem .75rem; font-size: .75rem; font-weight: 700; }
.body { padding: 1.25rem 1.35rem 1.35rem; display: flex; flex-direction: column; gap: .55rem; flex: 1; }
.body h3 { font-size: 1.4rem; }
.body p { color: var(--muted); font-size: .93rem; flex: 1; }
.buy { display: flex; align-items: center; justify-content: space-between; margin-top: .6rem; }
.price { font-family: var(--serif); font-size: 1.45rem; }
.buy .button { padding: .65rem 1.15rem; font-size: .9rem; }

/* Cart */
.cart { max-width: 44rem; margin: 2rem auto; text-align: center; }
.panel { background: var(--card); border: 1px solid var(--line); border-radius: 1.5rem; padding: 2rem; margin: 1.5rem 0 2rem; box-shadow: 0 30px 60px -45px rgba(60, 35, 18, .6); animation: rise .45s ease-out both; }
.panel > .line:first-child { border-top: 0; margin-top: 0; padding-top: 0; }
.check { width: 4rem; height: 4rem; margin: 0 auto 1rem; border-radius: 50%; background: #e5f3e6; color: #2e7d46; display: flex; align-items: center; justify-content: center; font-size: 2rem; }
.added { font-family: var(--serif); font-size: 1.45rem; }
.line { display: flex; align-items: center; gap: 1.1rem; text-align: start; border-top: 1px solid var(--line); margin-top: 1.6rem; padding-top: 1.6rem; }
.line img { width: 6rem; height: 6rem; object-fit: cover; border-radius: 1rem; }
.line .info { flex: 1; }
.line small { display: block; color: var(--muted); }
.line form { display: flex; align-items: center; gap: 1rem; }
.stepper { display: inline-flex; align-items: center; border: 1.5px solid var(--line); border-radius: 999px; overflow: hidden; }
.stepper button { width: 2.2rem; height: 2.2rem; border: 0; background: none; color: var(--ink); font: inherit; font-size: 1.2rem; cursor: pointer; }
.stepper button:hover:enabled { background: #f1e8dc; }
.stepper button:disabled { color: #cbbfb2; cursor: default; }
.stepper output { min-width: 2rem; text-align: center; font-weight: 700; }
.remove { border: 0; background: none; color: var(--muted); font: inherit; font-size: .85rem; text-decoration: underline; cursor: pointer; }
.remove:hover { color: #a1261b; }
.line > .price { min-width: 4rem; text-align: end; }
.actions { display: flex; justify-content: center; gap: 1rem; flex-wrap: wrap; }
.button.secondary { background: transparent; color: var(--ink); border: 1.5px solid var(--line); }
.button.secondary:hover { background: var(--card); box-shadow: none; }
.pay { text-align: start; }
.pay .row { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
.pay .button { width: 100%; margin-top: .4rem; padding: 1rem; }
.summary { list-style: none; border-bottom: 1px solid var(--line); margin-bottom: 1.5rem; padding-bottom: 1rem; }
.summary li { display: flex; justify-content: space-between; color: var(--muted); }
.summary li.sum { color: var(--ink); font-weight: 700; font-size: 1.15rem; margin-top: .6rem; }
.thanks h1 { margin-bottom: .6rem; }
.thanks p { color: var(--muted); margin-bottom: .4rem; }
.coupon { display: flex; align-items: end; gap: .75rem; text-align: start; border-top: 1px solid var(--line); margin-top: 1.6rem; padding-top: 1.2rem; }
.coupon label { flex: 1; margin: 0; }
.coupon .button { padding: .85rem 1.4rem; }
.applied { display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--line); margin-top: 1.6rem; padding-top: 1.2rem; color: #2e7d46; font-weight: 600; }
.panel .alert { margin: 1rem 0 0; text-align: start; }
.amounts { border-top: 1px solid var(--line); margin-top: 1.4rem; padding-top: 1rem; text-align: end; color: var(--muted); }
nav form { display: contents; }
nav button { border: 0; background: none; font: inherit; color: inherit; cursor: pointer; }
nav button:hover { color: var(--accent); }
.total { color: var(--ink); font-size: 1.15rem; margin-top: .4rem; font-weight: 700; }
.empty { color: var(--muted); font-size: 1.15rem; }

body:has(footer) { min-height: 100vh; display: flex; flex-direction: column; }
body:has(footer) > main { width: 100%; }
footer { margin-top: auto; background: var(--dark); color: #bfae9f; font-size: .88rem; }
footer .bar { padding-block: 2rem; flex-wrap: wrap; }
footer .brand { color: #fff; }

@keyframes rise { from { opacity: 0; } to { opacity: 1; } }
@media (max-width: 760px) {
  .login { grid-template-columns: 1fr; }
  .login-photo { min-height: 15rem; padding: 1.75rem; gap: 3rem; }
  .perks { grid-template-columns: 1fr; }
  .line { flex-wrap: wrap; }
  .line form { order: 3; width: 100%; justify-content: space-between; }
  nav a:not(.cart-link), nav button { display: none; }
}
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="16" fill="#b4622c"/><path d="M16 6c5 4 7 7.500 7 11.500a7 7 0 0 1-14 0C9 13.500 11 10 16 6Z" fill="#fff4e8"/><path d="M16 12c-3 4 3 6 0 11" stroke="#b4622c" stroke-width="2" fill="none" stroke-linecap="round"/></svg>`;
const brand = `<span class="brand">${LOGO}Ember &amp; Oak</span>`;
const arrow = '<span aria-hidden="true">&rarr;</span>';

// The cart lives in a cookie, so every browser (and every test) has its own and the server keeps no state.
const readCart = (req) => {
  const raw = /(?:^|;\s*)cart=([\d.]*)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
  const counts = raw.split('.').map(Number);
  return PRODUCTS.map((_p, i) => counts[i] || 0);
};
const cookie = (name, value) => `${name}=${value}; Path=/; HttpOnly; SameSite=Lax`;
const cartCookie = (counts) => cookie('cart', counts.join('.'));
const readCookie = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(req.headers.cookie ?? '')?.[1] ?? '';
const total = (counts) => counts.reduce((a, b) => a + b, 0);
const money = (amount) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;

/** Items, discount, delivery and total. Counted in cents, so that percentages stay exact. */
const amounts = (counts, coupon) => {
  const items = PRODUCTS.reduce((a, p, i) => a + p.price * counts[i], 0);
  const discount = coupon ? (items * COUPONS[coupon]) / 100 : 0;
  const free = BUG === 'delivery' ? items >= FREE_DELIVERY_OVER : items > FREE_DELIVERY_OVER;
  const delivery = free ? 0 : DELIVERY_FEE;
  const subtracted = BUG === 'discount' ? 0 : discount;
  return { items, discount, delivery, total: (items * 100 - Math.round(subtracted * 100) + delivery * 100) / 100 };
};
const discountText = (a) => `Discount -${money(a.discount)}`;
const deliveryText = (a) => `Delivery ${a.delivery ? money(a.delivery) : 'free'}`;

const html = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO)}">
<style>${CSS}</style>
</head>
<body>${body}</body>
</html>`;

const shell = (title, count, content) =>
  html(
    title,
    `<header class="top"><div class="bar">
  <a href="/products">${brand}</a>
  <nav><a href="/products">Shop</a><a class="cart-link" href="/cart">Cart <span class="badge">${count}</span></a><form method="post" action="/logout"><button type="submit">Sign out</button></form></nav>
</div></header>
<main>${content}</main>
<footer><div class="bar">${brand}<span>A demo shop. No real orders are placed.</span></div></footer>`,
  );

const login = (error = '') =>
  html(
    'Sign in',
    `<div class="login">
<aside class="login-photo">
  ${brand}
  <div><h2>Slow mornings start here.</h2><p>Small-batch roasting, honest sourcing, and your usual order one click away.</p></div>
</aside>
<main class="login-form"><div>
  <span class="eyebrow">Welcome back</span>
  <h1>Sign in</h1>
  <p class="sub">Good to see you again.</p>
  ${error && `<p class="alert" role="alert">${error}</p>`}
  <form method="post" action="/login">
    <label>Email <input name="email" type="email" autocomplete="email" placeholder="you@example.com" required></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" placeholder="Your password" required></label>
    <button class="button" type="submit">Log in ${arrow}</button>
  </form>
  <p class="hint">Demo account: any email, password <code>demo123</code></p>
</div></main>
</div>`,
  );

const card = (p) => `<li class="product">
  <div class="shot"><img src="/images/${p.image}.jpg" alt=""><span class="tag">${p.tag}</span></div>
  <div class="body">
    <h3>${p.name}</h3>
    <p>${p.note}</p>
    <div class="buy"><span class="price">$${p.price}</span><a class="button" href="/cart?item=${encodeURIComponent(p.name)}">Add ${p.name}</a></div>
  </div>
</li>`;

const products = (counts) =>
  shell(
    'Products',
    total(counts),
    `<section class="hero"><div>
  <span class="eyebrow">Freshly roasted this week</span>
  <h2>Your daily ritual, perfected.</h2>
  <p>From the first pour to the last crumb: everything is made in small batches and delivered while it is at its best.</p>
  <a class="button" href="#menu">Explore the menu ${arrow}</a>
</div></section>
<div class="perks">
  <div><strong>Roasted to order</strong>Shipped within 24 hours</div>
  <div><strong>Direct trade</strong>Fair prices for growers</div>
  <div><strong>Free delivery</strong>On orders over $40</div>
</div>
<div class="section-title" id="menu"><div><span class="eyebrow">The menu</span><h1>Products</h1></div></div>
<ul class="grid">${PRODUCTS.map(card).join('')}</ul>`,
  );

const line = (p, quantity) =>
  `<div class="line"><img src="/images/${p.image}.jpg" alt=""><div class="info"><strong>${p.name}</strong><small>$${p.price} each</small></div>
    <form method="post" action="/cart">
      <input type="hidden" name="item" value="${p.name}">
      <span class="stepper">
        <button name="action" value="decrease" aria-label="Decrease ${p.name}"${quantity <= 1 ? ' disabled' : ''}>&minus;</button>
        <output aria-label="${p.name} quantity">${quantity}</output>
        <button name="action" value="increase" aria-label="Increase ${p.name}"${quantity >= MAX_QUANTITY ? ' disabled' : ''}>+</button>
      </span>
      <button class="remove" name="action" value="remove" aria-label="Remove ${p.name}">Remove</button>
    </form>
    <span class="price">$${p.price * quantity}</span></div>`;

const cart = (counts, { added, coupon, badCoupon } = {}) => {
  const lines = PRODUCTS.flatMap((p, i) => (counts[i] ? [line(p, counts[i])] : []));
  const banner = PRODUCTS.some((p, i) => p.name === added && counts[i])
    ? `<div class="check" aria-hidden="true">&#10003;</div>
    <p class="added">${escape(added)} ${BUG === 'message' ? 'is now in your basket' : 'was added to your cart'}</p>`
    : '';
  const a = amounts(counts, coupon);
  const couponBox = coupon
    ? `<form class="applied" method="post" action="/cart"><span>Coupon ${coupon} applied</span><button class="remove" name="action" value="clear">Clear coupon</button></form>`
    : `<form class="coupon" method="post" action="/cart"><label>Coupon code <input name="coupon" autocomplete="off" placeholder="WELCOME10"></label><button class="button secondary" name="action" value="apply">Apply</button></form>
    ${badCoupon ? '<p class="alert" role="alert">This coupon is not valid</p>' : ''}`;
  const summary = `${couponBox}<div class="amounts"><p>Items ${money(a.items)}</p>${coupon ? `<p>${discountText(a)}</p>` : ''}<p>${deliveryText(a)}</p><p class="total">Total ${money(a.total)}</p></div>`;
  return shell(
    'Your cart',
    total(counts),
    `<div class="cart">
  <h1>Your cart</h1>
  <div class="panel">
  ${lines.length ? `${banner}${lines.join('')}${summary}` : '<p class="empty">Your cart is empty</p>'}
  </div>
  <div class="actions">
    <a class="button${lines.length ? ' secondary' : ''}" href="/products">${BUG === 'renamed' ? 'Back to the shop' : 'Continue shopping'}</a>
    ${lines.length ? `<a class="button" href="/payment">Proceed to payment ${arrow}</a>` : ''}
  </div>
</div>`,
  );
};

// ---------- Payment (pretend: nothing is charged or stored) ----------

const payment = (counts, coupon, { error = '', name = '' } = {}) => {
  const a = amounts(counts, coupon);
  return shell(
    'Payment',
    total(counts),
    `<div class="cart">
  <h1>Payment</h1>
  <div class="panel pay">
    <ul class="summary">
      ${PRODUCTS.flatMap((p, i) => (counts[i] ? [`<li><span>${counts[i]} &times; ${p.name}</span><span>$${p.price * counts[i]}</span></li>`] : [])).join('')}
      ${coupon ? `<li>${discountText(a)}</li>` : ''}
      <li>${deliveryText(a)}</li>
      <li class="sum">Amount to pay ${money(a.total)}</li>
    </ul>
    ${error && `<p class="alert" role="alert">${error}</p>`}
    <form method="post" action="/payment" novalidate>
      <label>Name on card <input name="name" autocomplete="off" value="${escape(name)}" placeholder="Dana Levi"></label>
      <label>Card number <input name="number" inputmode="numeric" autocomplete="off" placeholder="4242 4242 4242 4242"></label>
      <div class="row">
        <label>Expiry <input name="expiry" autocomplete="off" placeholder="MM/YY"></label>
        <label>CVV <input name="cvv" inputmode="numeric" autocomplete="off" placeholder="123"></label>
      </div>
      <button class="button" type="submit">Pay now</button>
    </form>
    <p class="hint">Demo only, nothing is charged. Use card <code>4242 4242 4242 4242</code>, expiry <code>12/30</code>, any CVV.</p>
  </div>
  <a class="button secondary" href="/cart">Back to cart</a>
</div>`,
  );
};

/** The first problem with the payment form, or an empty string. */
const paymentError = (form) => {
  const value = (name) => (form.get(name) ?? '').trim();
  if (!value('name')) return 'Enter the name on the card';
  if (!/^\d{16}$/.test(value('number').replace(/\s/g, ''))) return 'The card number must have 16 digits';
  const [, month, year] = /^(0[1-9]|1[0-2])\/(\d{2})$/.exec(value('expiry')) ?? [];
  if (!month) return 'Enter the expiry date as MM/YY';
  // Day 1 of the month after the expiry month.
  if (new Date(2000 + Number(year), Number(month), 1) <= new Date()) return 'This card has expired';
  if (!/^\d{3}$/.test(value('cvv'))) return 'The CVV must have 3 digits';
  return '';
};

const thankYou = (order) =>
  shell(
    'Order confirmed',
    0,
    `<div class="cart">
  <div class="panel thanks">
    <div class="check" aria-hidden="true">&#10003;</div>
    <h1>Thank you for your purchase!</h1>
    <p>Your order is on its way. We hope you enjoy every sip.</p>
    ${/^EO-\d{6}$/.test(order) ? `<p>Order number: <strong>${order}</strong></p>` : ''}
  </div>
  <a class="button" href="/products">Back to the menu</a>
</div>`,
  );

const readBody = (req) =>
  new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 10_000) req.destroy();
    });
    req.on('end', () => resolve(body));
  });
const readForm = async (req) => new URLSearchParams(await readBody(req));

// Signing in and out both start with an empty cart.
const fresh = (session) => ({ 'set-cookie': [cookie('session', session), cartCookie([]), cookie('coupon', '')] });
const emptied = () => ({ 'set-cookie': [cartCookie([]), cookie('coupon', '')] });
const orderNumber = () => `EO-${Math.floor(100000 + Math.random() * 900000)}`;
const readCoupon = (req) => (Object.hasOwn(COUPONS, readCookie(req, 'coupon')) ? readCookie(req, 'coupon') : '');

// ---------- JSON API ----------

const cartJson = (counts, coupon) => {
  const a = amounts(counts, coupon);
  return {
    items: PRODUCTS.flatMap((p, i) => (counts[i] ? [{ productId: i + 1, name: p.name, price: p.price, quantity: counts[i], lineTotal: p.price * counts[i] }] : [])),
    count: total(counts),
    coupon: coupon || null,
    itemsTotal: a.items,
    discount: a.discount,
    delivery: a.delivery,
    total: a.total,
  };
};

async function api(req, res, path) {
  const json = (status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
  };
  const fail = (status, error) => json(status, { error });
  let data = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    try {
      data = JSON.parse((await readBody(req)) || '{}') ?? {};
    } catch {
      return fail(400, 'The body is not valid JSON');
    }
  }
  const text = (value) => (typeof value === 'string' ? value : '');
  const route = `${req.method} ${path.replace(/^(\/api\/cart\/items)\/\d+$/, '$1/{productId}')}`;

  if (route === 'GET /api/products') {
    return json(200, { products: PRODUCTS.map((p, i) => ({ id: i + 1, name: p.name, price: p.price })), deliveryFee: DELIVERY_FEE, freeDeliveryOver: FREE_DELIVERY_OVER });
  }
  if (route === 'POST /api/login') {
    if (!text(data.email).includes('@')) return fail(400, 'Enter a valid email address');
    if (data.password !== 'demo123') return fail(401, 'Wrong email or password');
    return json(200, { email: data.email }, fresh(SESSION));
  }

  const routes = ['POST /api/logout', 'GET /api/cart', 'POST /api/cart/items', 'PUT /api/cart/items/{productId}', 'DELETE /api/cart/items/{productId}', 'PUT /api/cart/coupon', 'DELETE /api/cart/coupon', 'POST /api/orders'];
  if (!routes.includes(route)) return fail(404, 'Not found');
  if (readCookie(req, 'session') !== SESSION) return fail(401, 'Please sign in to continue');

  const counts = readCart(req);
  const coupon = readCoupon(req);
  const saved = () => json(200, cartJson(counts, coupon), { 'set-cookie': cartCookie(counts) });
  const isQuantity = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_QUANTITY;
  const badQuantity = `"quantity" must be a whole number from 1 to ${MAX_QUANTITY}`;

  if (route === 'POST /api/logout') {
    res.writeHead(204, fresh(''));
    return res.end();
  }
  if (route === 'GET /api/cart') return json(200, cartJson(counts, coupon));
  if (route === 'POST /api/cart/items') {
    const i = data.productId - 1;
    const quantity = data.quantity ?? 1;
    if (!PRODUCTS[i]) return fail(404, 'No such product');
    if (!isQuantity(quantity)) return fail(400, badQuantity);
    counts[i] = Math.min(counts[i] + quantity, MAX_QUANTITY);
    return saved();
  }
  if (path.startsWith('/api/cart/items/')) {
    const i = Number(path.split('/').pop()) - 1;
    if (!PRODUCTS[i]) return fail(404, 'No such product');
    if (req.method === 'PUT' && !isQuantity(data.quantity)) return fail(400, badQuantity);
    counts[i] = req.method === 'PUT' ? data.quantity : 0;
    return saved();
  }
  if (route === 'PUT /api/cart/coupon') {
    const code = text(data.code).trim().toUpperCase();
    if (!Object.hasOwn(COUPONS, code)) return fail(400, 'This coupon is not valid');
    return json(200, cartJson(counts, code), { 'set-cookie': cookie('coupon', code) });
  }
  if (route === 'DELETE /api/cart/coupon') return json(200, cartJson(counts, ''), { 'set-cookie': cookie('coupon', '') });

  // POST /api/orders
  if (!total(counts)) return fail(409, 'Your cart is empty');
  const error = paymentError(new URLSearchParams(['name', 'number', 'expiry', 'cvv'].map((k) => [k, text(data[k])])));
  if (error) return fail(400, error);
  return json(201, { order: orderNumber(), total: amounts(counts, coupon).total }, emptied());
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  const send = (body, headers = {}) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };
  const image = /^\/images\/([a-z]+)\.jpg$/.exec(url.pathname)?.[1];
  if (image) {
    try {
      const file = await readFile(new URL(`./images/${image}.jpg`, import.meta.url));
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=3600' });
      res.end(file);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  const redirect = (location, headers = {}) => {
    res.writeHead(303, { location, ...headers });
    res.end();
  };

  if (url.pathname.startsWith('/api/')) return api(req, res, url.pathname);

  const counts = readCart(req);
  const coupon = readCoupon(req);
  const form = req.method === 'POST' ? await readForm(req) : undefined;

  if (url.pathname === '/login' && form) {
    // Demo only: any email with the password "demo123".
    return form.get('password') === 'demo123' ? redirect('/products', fresh(SESSION)) : send(login('Wrong email or password'));
  }
  if (url.pathname === '/logout' && form) return redirect('/login', fresh(''));

  if (['/products', '/cart', '/payment', '/thank-you'].includes(url.pathname) && readCookie(req, 'session') !== SESSION) {
    return redirect('/login?required=1');
  }

  if (url.pathname === '/cart' && form) {
    const item = PRODUCTS.findIndex((p) => p.name === form.get('item'));
    const action = form.get('action');
    if (item >= 0 && action === 'increase') counts[item] = Math.min(counts[item] + 1, MAX_QUANTITY);
    if (item >= 0 && action === 'decrease') counts[item] = Math.max(counts[item] - 1, 1);
    if (item >= 0 && action === 'remove') counts[item] = 0;
    if (action === 'clear') return redirect('/cart', { 'set-cookie': cookie('coupon', '') });
    if (action === 'apply') {
      const code = (form.get('coupon') ?? '').trim().toUpperCase();
      return Object.hasOwn(COUPONS, code) ? redirect('/cart', { 'set-cookie': cookie('coupon', code) }) : redirect('/cart?coupon=invalid');
    }
    return redirect('/cart', { 'set-cookie': cartCookie(counts) });
  }
  if (url.pathname === '/payment' && form) {
    if (!total(counts)) return redirect('/cart');
    const error = paymentError(form);
    if (error) return send(payment(counts, coupon, { error, name: form.get('name') ?? '' }));
    return redirect(`/thank-you?order=${orderNumber()}`, emptied());
  }
  if (url.pathname === '/products') return send(products(counts));
  if (url.pathname === '/payment') return total(counts) ? send(payment(counts, coupon)) : redirect('/cart');
  if (url.pathname === '/thank-you') return send(thankYou(url.searchParams.get('order') ?? ''));
  if (url.pathname === '/cart') {
    const item = PRODUCTS.findIndex((p) => p.name === url.searchParams.get('item'));
    if (item < 0) return send(cart(counts, { added: url.searchParams.get('added'), coupon, badCoupon: url.searchParams.get('coupon') === 'invalid' }));
    counts[item] = Math.min(counts[item] + 1, MAX_QUANTITY);
    // Redirect, so that reloading the page does not add the product again.
    return redirect(`/cart?added=${encodeURIComponent(PRODUCTS[item].name)}`, { 'set-cookie': cartCookie(counts) });
  }
  send(login(url.searchParams.has('required') ? 'Please sign in to continue' : ''));
}).listen(PORT, '127.0.0.1', () => console.log(`Demo shop on http://127.0.0.1:${PORT}/login${BUG ? `  (planted bug: ${BUG})` : ''}`));
