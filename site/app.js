import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";
import config from "./config.js";
import { scanBarcode } from "./scanner.js";

const sb = createClient(config.supabaseUrl, config.supabaseKey);
const app = document.getElementById("app");
const ME_KEY = "uci-library.borrower";
const PAGE = 50;

const state = {
  me: JSON.parse(localStorage.getItem(ME_KEY) || "null"), // {email}
  mine: new Map(),     // book_id -> {checked_out_at, due_at, returned_at}, for state.me
  librarian: false,
  session: null,
  books: null,         // public catalog rows
  loans: new Map(),    // book_id -> open loan with borrower email (librarians only)
  query: "", category: "", availableOnly: false, shown: PAGE,
};

// ---------------------------------------------------------------- helpers

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const fmtDate = (iso) => iso ? new Date(iso).toLocaleDateString(undefined,
  { day: "numeric", month: "short", year: "numeric" }) : "";
const overdue = (b) => b.status === "checked_out" && b.due_at && new Date(b.due_at) < new Date();
const dueText = (b) => overdue(b) ? `overdue, was due ${fmtDate(b.due_at)}` : `due ${fmtDate(b.due_at)}`;
const fold = (s) => String(s || "").toLocaleLowerCase("en")
  .replace(/ı/g, "i").normalize("NFD").replace(/[̀-ͯ]/g, "");

function toIsbn13(raw) {
  const s = String(raw || "").replace(/[^0-9Xx]/g, "").toUpperCase();
  let core;
  if (s.length === 10 && /^\d{9}/.test(s)) core = "978" + s.slice(0, 9);
  else if (s.length === 13 && /^\d+$/.test(s)) core = s.slice(0, 12);
  else return String(raw || "").trim();
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}

const flashEl = document.getElementById("flash");
let flashAt = 0;
function flash(text, bad = false) {
  flashEl.textContent = text;
  flashEl.className = bad ? "bad" : "";
  flashAt = Date.now();
}

function errText(e) {
  const m = e?.message || String(e);
  return /Failed to fetch|NetworkError|Load failed/i.test(m)
    ? "Couldn't reach the library. Check your connection." : m;
}

async function run(fn, okText) {
  try {
    await fn();
    if (okText) flash(okText);
    return true;
  } catch (e) {
    flash(errText(e), true);
    return false;
  }
}

function must({ data, error }) {
  if (error) throw error;
  return data;
}

const STATUS = { on_shelf: "Available", checked_out: "Checked out", in_bin: "Returned" };

// Same Dewey -> category table as scripts/import_librarything.py.
const CATEGORIES = [
  [220, 220, "Bible: general & study"], [221, 224, "Old Testament"],
  [225, 229, "New Testament"], [230, 239, "Theology & doctrine"],
  [248, 248, "Christian living"], [240, 249, "Devotional & ethics"],
  [250, 259, "Pastoral ministry"], [266, 266, "Missions"],
  [269, 269, "Evangelism & renewal"], [260, 268, "Church life"],
  [270, 279, "Church history"], [280, 289, "Denominations"],
  [290, 299, "Other religions"], [200, 219, "Religion: general"],
  [100, 199, "Philosophy & psychology"], [306, 306, "Marriage & family"],
  [640, 649, "Marriage & family"], [650, 659, "Leadership & work"],
  [300, 399, "Society & education"], [500, 699, "Science & health"],
  [700, 799, "Arts & music"], [800, 899, "Literature & fiction"],
  [900, 999, "History, geography & biography"], [400, 499, "Languages"],
  [0, 99, "Reference"],
];
function categoryFor(ddc) {
  const m = /^(\d{1,3})/.exec(ddc || "");
  if (!m) return "";
  const n = Number(m[1]);
  return (CATEGORIES.find(([lo, hi]) => n >= lo && n <= hi) || [0, 0, "Other"])[2];
}
const titleSort = (t) => String(t || "").replace(/^(the|a|an)\s+/i, "").trim();
function authorSort(authors) {
  const parts = String(authors || "").split(",")[0].trim().split(/\s+/);
  return parts.length > 1 ? `${parts.at(-1)}, ${parts.slice(0, -1).join(" ")}` : parts[0];
}

// ------------------------------------------------------------------- data

const indexRow = (b) => { b._s = fold([b.title, b.authors, b.series, b.isbn, b.category].join(" ")); return b; };

async function loadBooks() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const data = must(await sb.from("catalog").select("*").order("id").range(from, from + 999));
    rows.push(...data);
    if (data.length < 1000) break;
  }
  rows.forEach(indexRow);
  rows.sort((a, b) => fold(a.title_sort || a.title).localeCompare(fold(b.title_sort || b.title)));
  state.books = rows;
}

async function refreshBook(id) {
  const row = must(await sb.from("catalog").select("*").eq("id", id).maybeSingle());
  const i = state.books.findIndex((b) => b.id === id);
  if (row) { indexRow(row); if (i >= 0) state.books[i] = row; else state.books.push(row); }
  else if (i >= 0) state.books.splice(i, 1);
}

async function loadMine() {
  state.mine = new Map();
  if (!state.me) return;
  const loans = must(await sb.rpc("my_loans", { p_email: state.me.email }));
  for (const l of loans) state.mine.set(l.book_id, l);
}

async function loadLoans() {
  state.loans = new Map();
  if (!state.librarian) return;
  const rows = must(await sb.from("loans")
    .select("book_id,borrower_email,checked_out_at,due_at,returned_at")
    .is("reshelved_at", null));
  for (const l of rows) state.loans.set(l.book_id, l);
}

const book = (id) => state.books.find((b) => b.id === Number(id));

function setMe(me) {
  state.me = me;
  if (me) localStorage.setItem(ME_KEY, JSON.stringify(me));
  else localStorage.removeItem(ME_KEY);
}

async function afterChange(id) {
  await Promise.all([refreshBook(id), loadMine(), loadLoans()]);
}

// ---------------------------------------------------------------- actions

async function checkout(b, email) {
  let due;
  if (await run(async () => {
    due = must(await sb.rpc("checkout", { p_book_id: b.id, p_email: email }));
    setMe({ email: email.trim().toLowerCase() });
    await afterChange(b.id);
  })) {
    flash(`Checked out: ${b.title}. Due back ${fmtDate(due)}.`);
    render();
  }
}

async function returnBook(b) {
  if (await run(async () => {
    must(await sb.rpc("return_book", { p_book_id: b.id, p_email: state.me.email }));
    await afterChange(b.id);
  }, "Returned. Please put it in the return bin.")) render();
}

async function undo(b) {
  if (await run(async () => {
    must(await sb.rpc("cancel_checkout", { p_book_id: b.id, p_email: state.me.email }));
    await afterChange(b.id);
  }, "Checkout undone.")) render();
}

async function reshelve(b) {
  if (await run(async () => {
    must(await sb.rpc("reshelve", { p_book_id: b.id }));
    await afterChange(b.id);
  }, `Reshelved: ${b.title}.`)) render();
}

// The controls for one book, given its status and who's looking.
function actionsFor(b) {
  const out = [];
  if (b.status === "on_shelf") {
    if (state.me) {
      out.push(`<button class="btn" data-act="checkout" data-id="${b.id}">Check out</button>
        <span class="quiet small">as ${h(state.me.email)} · <button class="link" data-act="forget">not you?</button></span>`);
    } else {
      out.push(`<form class="stack" data-checkout="${b.id}">
        <label>Your email<input name="email" type="email" autocomplete="email" required></label>
        <button class="btn">Check out</button>
        <p class="quiet small">Loans are for 3 weeks. You'll get an email reminder before the due date.</p></form>`);
    }
  } else if (state.mine.has(b.id) && b.status === "checked_out") {
    out.push(`<button class="btn" data-act="return" data-id="${b.id}">Return</button>`);
    if (Date.now() - new Date(b.checked_out_at) < 15 * 60000) {
      out.push(`<button class="btn plain" data-act="undo" data-id="${b.id}">Undo checkout</button>`);
    }
  }
  if (state.librarian && b.status !== "on_shelf") {
    out.push(`<button class="btn ${b.status === "in_bin" ? "" : "plain"}" data-act="reshelve" data-id="${b.id}">Reshelve</button>`);
  }
  return out.join("");
}

const ACTIONS = {
  checkout: (b) => checkout(b, state.me.email),
  return: returnBook, undo, reshelve,
};

app.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  e.preventDefault();
  if (el.dataset.act === "forget") { forget(); return; }
  const b = book(el.dataset.id);
  if (b && ACTIONS[el.dataset.act]) { el.disabled = true; ACTIONS[el.dataset.act](b); }
});

app.addEventListener("submit", (e) => {
  const form = e.target.closest("[data-checkout]");
  if (!form) return;
  e.preventDefault();
  const b = book(form.dataset.checkout);
  e.submitter.disabled = true;
  checkout(b, form.email.value).finally(() => { e.submitter.disabled = false; });
});

function forget() {
  setMe(null);
  state.mine = new Map();
  render();
}

// --------------------------------------------------------------- scanning

async function scanAndOpen() {
  const code = await scanBarcode();
  if (code) location.hash = `#/isbn/${encodeURIComponent(toIsbn13(code))}`;
}
document.getElementById("scan").onclick = scanAndOpen;

// ---------------------------------------------------------------- screens

function statusText(b) {
  const loan = state.loans.get(b.id);
  if (b.status === "checked_out") {
    if (state.mine.has(b.id)) return `Checked out to you, ${dueText(b)}`;
    return loan ? `Checked out by ${h(loan.borrower_email)}, ${dueText(b)}` : `Checked out, ${dueText(b)}`;
  }
  if (b.status === "in_bin") {
    return `Returned ${fmtDate(b.returned_at)}${loan ? ` by ${h(loan.borrower_email)}` : ""}, waiting to be reshelved`;
  }
  return b.shelf ? `Available · shelf ${h(b.shelf)}` : "Available";
}

function bookItem(b) {
  const status = b.status === "on_shelf" ? ""
    : ` · <span class="out">${b.status === "checked_out" ? `Checked out, ${dueText(b)}` : STATUS[b.status]}</span>`;
  return `<li><a class="item" href="#/book/${b.id}">
    <span class="t">${h(b.title)}</span>
    <span class="sub">${h(b.authors || "Unknown author")}${status}</span></a></li>`;
}

function viewCatalog() {
  const cats = [...new Set(state.books.map((b) => b.category).filter(Boolean))].sort();
  app.innerHTML = `
    <input id="q" type="search" placeholder="Search by title, author or ISBN"
           value="${h(state.query)}" autocomplete="off" aria-label="Search">
    <div class="row filters">
      <select id="cat" aria-label="Category">
        <option value="">All categories</option>
        ${cats.map((c) => `<option ${c === state.category ? "selected" : ""}>${h(c)}</option>`).join("")}
      </select>
      <label class="inline"><input type="checkbox" id="avail" ${state.availableOnly ? "checked" : ""}> Available</label>
    </div>
    <p class="count" id="count"></p>
    <ul class="list" id="list"></ul>
    <div class="actions"><button class="btn plain" id="more" hidden>Show more</button></div>`;
  const draw = () => {
    const words = fold(state.query).split(/\s+/).filter(Boolean);
    const hits = state.books.filter((b) =>
      (!state.category || b.category === state.category) &&
      (!state.availableOnly || b.status === "on_shelf") &&
      words.every((w) => b._s.includes(w)));
    app.querySelector("#count").textContent = `${hits.length} ${hits.length === 1 ? "book" : "books"}`;
    app.querySelector("#list").innerHTML = hits.slice(0, state.shown).map(bookItem).join("");
    app.querySelector("#more").hidden = hits.length <= state.shown;
  };
  draw();
  app.querySelector("#q").oninput = (e) => { state.query = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#cat").onchange = (e) => { state.category = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#avail").onchange = (e) => { state.availableOnly = e.target.checked; state.shown = PAGE; draw(); };
  app.querySelector("#more").onclick = () => { state.shown += PAGE * 2; draw(); };
}

function viewBook(id) {
  const b = book(id);
  if (!b) { app.innerHTML = `<p>That book isn't in the catalog.</p><p><a href="#/">Back to the catalog</a></p>`; return; }
  const others = state.books.filter((x) => x.isbn && x.isbn === b.isbn && x.id !== b.id);
  const facts = [
    ["Published", b.publication || b.year], ["Category", b.category], ["Series", b.series],
    ["Shelf", b.shelf], ["Format", b.format], ["Language", b.language],
    ["ISBN", b.isbn], ["Dewey", b.ddc], ["Notes", b.notes],
  ].filter(([, v]) => v);
  app.innerHTML = `
    <h1>${h(b.title)}</h1>
    <p class="author">${h(b.authors || "Unknown author")}</p>
    <p>${statusText(b)}</p>
    <div class="actions">${actionsFor(b)}</div>
    <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${h(v)}</dd>`).join("")}</dl>
    ${others.length ? `<h2>Other copies</h2><ul class="list">${others.map(bookItem).join("")}</ul>` : ""}
    ${state.librarian ? `<p class="small" style="margin-top:2rem"><a href="#/edit/${b.id}">Edit</a></p>` : ""}`;
}

// After a scan: the matching copies, with the likely action first.
function viewIsbn(code) {
  const isbn = toIsbn13(decodeURIComponent(code));
  const copies = state.books.filter((b) => b.isbn === isbn);
  if (!copies.length) {
    app.innerHTML = `
      <h1>Not found</h1>
      <p>No book with ISBN ${h(isbn)}. Some books carry a store barcode instead;
      try the ISBN on the copyright page, or search by title.</p>
      <div class="actions">
        <button class="btn" id="again">Scan again</button>
        <a href="#/">Search</a>
        ${state.librarian ? `<a href="#/add?isbn=${encodeURIComponent(isbn)}">Add this book</a>` : ""}
      </div>`;
    app.querySelector("#again").onclick = scanAndOpen;
    return;
  }
  const mine = copies.find((b) => b.status === "checked_out" && state.mine.has(b.id));
  const free = copies.find((b) => b.status === "on_shelf");
  const binned = state.librarian ? copies.filter((b) => b.status === "in_bin") : [];
  const focus = mine || binned[0] || free || copies[0];
  app.innerHTML = `
    <h1>${h(focus.title)}</h1>
    <p class="author">${h(focus.authors || "Unknown author")}</p>
    <p>${statusText(focus)}</p>
    <div class="actions">${actionsFor(focus)}</div>
    ${copies.length > 1 ? `<h2>${copies.length} copies</h2><ul class="list">${copies.map(bookItem).join("")}</ul>` : ""}
    <div class="actions"><button class="link" id="again">Scan another</button></div>`;
  app.querySelector("#again").onclick = scanAndOpen;
}

function viewMine() {
  if (!state.me) {
    app.innerHTML = `
      <h1>My books</h1>
      <form class="stack" id="login">
        <label>Email<input name="email" type="email" autocomplete="email" required></label>
        <button class="btn">Continue</button>
      </form>
      <p class="quiet small">Use the email you checked out with.</p>`;
    app.querySelector("#login").onsubmit = async (e) => {
      e.preventDefault();
      const email = e.target.email.value.trim().toLowerCase();
      setMe({ email });
      if (await run(loadMine)) render(); else setMe(null);
    };
    return;
  }
  const mine = state.books.filter((b) => state.mine.has(b.id))
    .sort((a, b) => a.checked_out_at.localeCompare(b.checked_out_at));
  const out = mine.filter((b) => b.status === "checked_out");
  const back = mine.filter((b) => b.status === "in_bin");
  app.innerHTML = `
    <h1>My books</h1>
    <p class="quiet">${h(state.me.email)} · <button class="link" data-act="forget">sign out</button></p>
    ${out.length ? `<ul class="list">${out.map((b) => `<li class="entry">
        <a href="#/book/${b.id}">${h(b.title)}</a>
        <span class="sub small ${overdue(b) ? "" : "quiet"}">${overdue(b) ? "Overdue, was due" : "Due"} ${fmtDate(b.due_at)}</span>
        <div class="actions">${actionsFor(b)}</div></li>`).join("")}</ul>`
      : `<p>You have no books checked out.</p>`}
    ${back.length ? `<h2>Returned, not yet reshelved</h2><ul class="list">${back.map(bookItem).join("")}</ul>` : ""}`;
}

// --------------------------------------------------------------- librarian

function viewLibrarianLogin() {
  app.innerHTML = `
    <h1>Librarian sign-in</h1>
    <form class="stack" id="lib">
      <label>Email<input name="email" type="email" autocomplete="username" required></label>
      <label>Password<input name="pass" type="password" autocomplete="current-password" required></label>
      <button class="btn">Sign in</button>
    </form>`;
  app.querySelector("#lib").onsubmit = async (e) => {
    e.preventDefault();
    e.submitter.disabled = true;
    const { error } = await sb.auth.signInWithPassword({
      email: e.target.email.value.trim(), password: e.target.pass.value });
    e.submitter.disabled = false;
    if (error) { flash(/invalid/i.test(error.message) ? "Wrong email or password." : errText(error), true); return; }
    await checkLibrarian();
    if (!state.librarian) { flash("That account isn't a librarian.", true); await sb.auth.signOut(); return; }
    render();
  };
}

function viewAdmin() {
  if (!state.librarian) return viewLibrarianLogin();
  const bin = state.books.filter((b) => b.status === "in_bin")
    .sort((a, b) => a.returned_at.localeCompare(b.returned_at));
  const out = state.books.filter((b) => b.status === "checked_out")
    .sort((a, b) => a.due_at.localeCompare(b.due_at));
  const who = (b) => h(state.loans.get(b.id)?.borrower_email || "");
  app.innerHTML = `
    <h1>Librarian</h1>
    <div class="actions"><a class="btn" href="#/add">Add a book</a></div>

    <h2>Return bin (${bin.length})</h2>
    ${bin.length ? `<ul class="list">${bin.map((b) => `<li class="entry">
        <a href="#/book/${b.id}">${h(b.title)}</a>
        <span class="sub quiet small">${who(b)} · returned ${fmtDate(b.returned_at)}</span>
        <div class="actions">${actionsFor(b)}</div></li>`).join("")}</ul>
      <div class="actions"><button class="btn plain" id="allBin">Reshelve all</button></div>`
      : `<p class="quiet">Empty.</p>`}

    <h2>Checked out (${out.length})</h2>
    ${out.length ? `<ul class="list">${out.map((b) => `<li class="entry">
        <a href="#/book/${b.id}">${h(b.title)}</a>
        <span class="sub small ${overdue(b) ? "" : "quiet"}">${who(b)} · ${dueText(b)}</span></li>`).join("")}</ul>`
      : `<p class="quiet">Nothing.</p>`}

    <h2>Download</h2>
    <p class="small"><button class="link" data-dl="books">Books</button> ·
      <button class="link" data-dl="loans">Loan history</button></p>
    <p class="quiet small">Loan history is only kept in Supabase. Download a copy now and then.</p>`;

  app.querySelector("#allBin")?.addEventListener("click", async (e) => {
    if (!confirm(`Reshelve all ${bin.length} books in the bin?`)) return;
    e.target.disabled = true;
    await run(async () => {
      for (const b of bin) must(await sb.rpc("reshelve", { p_book_id: b.id }));
      await Promise.all([loadBooks(), loadLoans()]);
    }, "All reshelved.");
    render();
  });
  app.querySelectorAll("[data-dl]").forEach((el) => el.onclick = () => run(() => download(el.dataset.dl)));
}

function csv(rows, cols) {
  const cell = (v) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n");
}

async function fetchAll(table, select) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const data = must(await sb.from(table).select(select).order("id").range(from, from + 999));
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

async function download(what) {
  let text;
  if (what === "books") {
    text = csv(await fetchAll("books", "*"), ["id", "title", "authors", "author_sort", "isbn",
      "publication", "year", "ddc", "category", "shelf", "language", "series", "format", "notes",
      "lt_books_id", "copy_number", "withdrawn_at", "created_at"]);
  } else {
    const rows = (await fetchAll("loans", "id,book_id,books(title),borrower_email,checked_out_at,due_at,returned_at,reshelved_at"))
      .map((r) => ({ ...r, title: r.books?.title }));
    text = csv(rows, ["id", "book_id", "title", "borrower_email",
      "checked_out_at", "due_at", "returned_at", "reshelved_at"]);
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = `uci-library-${what}-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Look a book up by ISBN: Open Library first, then Google Books.
async function lookupIsbn(isbn) {
  try {
    const r = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
    const d = (await r.json())[`ISBN:${isbn}`];
    if (d) {
      const year = /\d{4}/.exec(d.publish_date || "")?.[0] || "";
      const pub = d.publishers?.[0]?.name;
      return {
        title: d.subtitle ? `${d.title}: ${d.subtitle}` : d.title,
        authors: (d.authors || []).map((a) => a.name).join(", "),
        publication: [pub && year ? `${pub} (${year})` : pub || year,
          d.number_of_pages && `${d.number_of_pages} pages`].filter(Boolean).join(", "),
        year,
        ddc: d.classifications?.dewey_decimal_class?.[0] || "",
      };
    }
  } catch { /* try the next source */ }
  try {
    const r = await fetch(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`);
    const v = (await r.json()).items?.[0]?.volumeInfo;
    if (v) {
      const year = /\d{4}/.exec(v.publishedDate || "")?.[0] || "";
      return {
        title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
        authors: (v.authors || []).join(", "),
        publication: v.publisher && year ? `${v.publisher} (${year})` : v.publisher || year,
        year,
        language: { en: "English", tr: "Turkish", de: "German", fr: "French" }[v.language] || "",
      };
    }
  } catch { /* nothing found */ }
  return null;
}

const FIELDS = [
  ["title", "Title", true], ["authors", "Authors"], ["author_sort", "Sort author as (Last, First)"],
  ["isbn", "ISBN"], ["publication", "Publisher"], ["year", "Year"], ["category", "Category"],
  ["ddc", "Dewey number"], ["shelf", "Shelf"], ["series", "Series"], ["language", "Language"],
  ["format", "Format"], ["notes", "Notes"],
];

function viewForm(id, params) {
  if (!state.librarian) return viewLibrarianLogin();
  const editing = id ? book(id) : null;
  if (id && !editing) { app.innerHTML = `<p>Book not found.</p>`; return; }
  const b = editing || { isbn: params.get("isbn") || "", language: "English" };
  const cats = [...new Set(state.books.map((x) => x.category).filter(Boolean))].sort();
  app.innerHTML = `
    <h1>${editing ? "Edit book" : "Add a book"}</h1>
    ${editing ? "" : `<div class="actions"><button type="button" class="btn" id="scanIsbn">Scan barcode</button>
      <span class="quiet small">fills in the details</span></div>`}
    <form id="bookForm" class="stack">
      ${FIELDS.map(([k, label, req]) => k === "isbn" ? `
        <label>${label}<span class="row" style="margin-top:.25rem">
          <input name="isbn" inputmode="numeric" value="${h(b.isbn)}" style="margin:0">
          <button type="button" class="btn plain" id="lookup">Look up</button></span></label>`
      : k === "notes" ? `<label>${label}<textarea name="notes" rows="2">${h(b.notes)}</textarea></label>`
      : `<label>${label}<input name="${k}" value="${h(b[k])}" ${req ? "required" : ""}
          ${k === "category" ? 'list="cats"' : ""} ${k === "year" ? 'inputmode="numeric"' : ""}></label>`).join("")}
      <datalist id="cats">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist>
      ${editing ? "" : `<label>Copies<input name="copies" type="number" min="1" max="20" value="1"></label>`}
      <div class="actions">
        <button class="btn">${editing ? "Save" : "Add"}</button>
        <a href="${editing ? `#/book/${editing.id}` : "#/admin"}">Cancel</a>
        ${editing ? `<button type="button" class="link" id="remove" style="margin-left:auto">Remove from catalog</button>` : ""}
      </div>
    </form>`;

  const form = app.querySelector("#bookForm");
  const fill = (d) => {
    for (const [k, v] of Object.entries(d)) {
      if (v && form.elements[k] && !form.elements[k].value) form.elements[k].value = v;
    }
    if (d.ddc && !form.elements.category.value) form.elements.category.value = categoryFor(d.ddc);
  };
  const doLookup = async () => {
    const isbn = toIsbn13(form.elements.isbn.value);
    if (!/^\d{13}$/.test(isbn)) { flash("That doesn't look like an ISBN.", true); return; }
    form.elements.isbn.value = isbn;
    const dupes = state.books.filter((x) => x.isbn === isbn && x.id !== editing?.id);
    if (dupes.length && !editing) {
      fill(Object.fromEntries(FIELDS.map(([k]) => [k, dupes[0][k]]).filter(([k]) => k !== "notes")));
      flash(`Already in the catalog (${dupes.length} ${dupes.length === 1 ? "copy" : "copies"}). This adds another copy.`);
      return;
    }
    flash("Looking it up…");
    const found = await lookupIsbn(isbn);
    if (found) { fill(found); flash("Found. Check the details, then add."); }
    else flash("No details found online. Please type them in.", true);
  };
  app.querySelector("#lookup").onclick = doLookup;
  app.querySelector("#scanIsbn")?.addEventListener("click", async () => {
    const code = await scanBarcode();
    if (!code) return;
    form.elements.isbn.value = code;
    if (!form.elements.title.value) doLookup();
  });
  if (!editing && b.isbn) doLookup();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const row = {};
    for (const [k] of FIELDS) { const v = form.elements[k].value.trim(); row[k] = v === "" ? null : v; }
    row.isbn = row.isbn ? toIsbn13(row.isbn) : null;
    row.year = row.year && /^\d{1,4}$/.test(row.year) ? Number(row.year) : null;
    row.title_sort = titleSort(row.title);
    row.author_sort = row.author_sort || (row.authors ? authorSort(row.authors) : null);
    e.submitter.disabled = true;
    if (editing) {
      if (await run(async () => {
        must(await sb.from("books").update(row).eq("id", editing.id));
        await refreshBook(editing.id);
      }, "Saved.")) location.hash = `#/book/${editing.id}`;
    } else {
      const n = Math.min(Math.max(Number(form.elements.copies.value) || 1, 1), 20);
      const existing = row.isbn ? state.books.filter((x) => x.isbn === row.isbn).length : 0;
      const rows = Array.from({ length: n }, (_, i) => ({ ...row, copy_number: existing + i + 1 }));
      let added;
      if (await run(async () => {
        added = must(await sb.from("books").insert(rows).select("id"));
        for (const r of added) await refreshBook(r.id);
      }, n === 1 ? "Added." : `Added ${n} copies.`)) location.hash = `#/book/${added[0].id}`;
    }
    e.submitter.disabled = false;
  };

  app.querySelector("#remove")?.addEventListener("click", async () => {
    if (editing.status !== "on_shelf") { flash("Reshelve it first, then remove it.", true); return; }
    if (!confirm(`Remove "${editing.title}" from the catalog?`)) return;
    if (await run(async () => {
      const { error } = await sb.from("books").delete().eq("id", editing.id);
      if (error?.code === "23503") {
        // Has loan history: keep the record, hide it.
        must(await sb.from("books").update({ withdrawn_at: new Date().toISOString() }).eq("id", editing.id));
      } else if (error) throw error;
      await refreshBook(editing.id);
    }, "Removed.")) location.hash = "#/";
  });
}

// ----------------------------------------------------------------- router

function chrome(route) {
  document.getElementById("adminLink").hidden = !state.librarian;
  document.querySelectorAll("nav a").forEach((a) => {
    const r = a.getAttribute("href").slice(2);
    a.classList.toggle("on", r === route || (r === "admin" && (route === "add" || route === "edit")));
  });
  document.getElementById("footer").innerHTML = state.librarian
    ? `Signed in as librarian ${h(state.session?.user?.email)} · <button class="link" id="libOut">Sign out</button>`
    : "";
  document.getElementById("libOut")?.addEventListener("click", () => sb.auth.signOut());
}

function render() {
  // A message outlives the page change an action makes, not later ones.
  if (Date.now() - flashAt > 1500) flashEl.textContent = "";
  const [path, query = ""] = (location.hash.slice(1) || "/").split("?");
  const parts = path.split("/").filter(Boolean);
  chrome(parts[0] || "");
  if (!state.books) { app.innerHTML = `<p class="quiet">Loading…</p>`; return; }
  switch (parts[0]) {
    case undefined: return viewCatalog();
    case "book": return viewBook(parts[1]);
    case "isbn": return viewIsbn(parts[1] || "");
    case "mine": return viewMine();
    case "admin": return viewAdmin();
    case "add": return viewForm(null, new URLSearchParams(query));
    case "edit": return viewForm(parts[1], new URLSearchParams(query));
    default: location.hash = "#/";
  }
}

async function checkLibrarian() {
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  state.librarian = false;
  if (state.session) state.librarian = !!(await sb.rpc("is_librarian")).data;
  await loadLoans();
}

sb.auth.onAuthStateChange((event, session) => {
  state.session = session;
  if (event === "SIGNED_OUT") {
    state.librarian = false;
    state.loans = new Map();
    render();
  }
});

let lastRoute = null;
window.addEventListener("hashchange", () => {
  const route = location.hash.split("?")[0];
  if (route !== lastRoute) window.scrollTo(0, 0);
  lastRoute = route;
  render();
});

(async () => {
  try {
    await Promise.all([loadBooks(), loadMine(), checkLibrarian()]);
  } catch (e) {
    app.innerHTML = `<p>${h(errText(e))}</p><p><button class="btn" onclick="location.reload()">Try again</button></p>`;
    return;
  }
  render();
})();
