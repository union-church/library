import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";
import config from "./config.js";
import { scanBarcode } from "./scanner.js";

const sb = createClient(config.supabaseUrl, config.supabaseKey);
const app = document.getElementById("app");
const ME_KEY = "library.member";
const PAGE = 60;

const state = {
  session: null,
  librarian: false,
  me: JSON.parse(localStorage.getItem(ME_KEY) || "null"), // {id, name}
  books: null,      // catalog rows
  members: null,
  query: "",
  category: "",
  availableOnly: false,
  shown: PAGE,
};

// ---------------------------------------------------------------- helpers

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

const fmtDate = (iso) => iso ? new Date(iso).toLocaleDateString(undefined,
  { day: "numeric", month: "short", year: "numeric" }) : "";

const daysSince = (iso) => Math.floor((Date.now() - new Date(iso)) / 86400000);

function fold(s) {
  return String(s || "").toLocaleLowerCase("en")
    .replace(/ı/g, "i").normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Returns an ISBN-13 for anything that looks like an ISBN, else the input.
export function toIsbn13(raw) {
  const s = String(raw || "").replace(/[^0-9Xx]/g, "").toUpperCase();
  let core;
  if (s.length === 10 && /^\d{9}/.test(s)) core = "978" + s.slice(0, 9);
  else if (s.length === 13 && /^\d+$/.test(s)) core = s.slice(0, 12);
  else return String(raw || "").trim();
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
  return core + ((10 - (sum % 10)) % 10);
}

function toast(text, kind = "") {
  const el = document.getElementById("toast");
  el.textContent = text;
  el.className = `toast show ${kind}`;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.className = "toast"; }, 3500);
}

function errText(error) {
  const m = error?.message || String(error);
  if (/Failed to fetch|NetworkError/i.test(m)) return "Couldn't reach the library database. Check your connection.";
  return m;
}

async function run(fn, okText) {
  try {
    await fn();
    if (okText) toast(okText, "ok");
    return true;
  } catch (e) {
    toast(errText(e), "bad");
    return false;
  }
}

function must({ data, error }) {
  if (error) throw error;
  return data;
}

const STATUS = {
  on_shelf: ["On the shelf", "ok"],
  checked_out: ["Checked out", "out"],
  in_bin: ["In the return bin", "bin"],
};
const pill = (s) => `<span class="pill ${STATUS[s][1]}">${STATUS[s][0]}</span>`;

// Same Dewey -> shelf category table as scripts/import_librarything.py.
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

function titleSort(title) {
  return String(title || "").replace(/^(the|a|an)\s+/i, "").trim();
}

function authorSort(authors) {
  const first = String(authors || "").split(",")[0].trim();
  const parts = first.split(/\s+/);
  return parts.length > 1 ? `${parts.at(-1)}, ${parts.slice(0, -1).join(" ")}` : first;
}

// ------------------------------------------------------------------- data

async function loadBooks() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const data = must(await sb.from("catalog").select("*").order("id").range(from, from + 999));
    rows.push(...data);
    if (data.length < 1000) break;
  }
  for (const b of rows) b._search = fold([b.title, b.authors, b.series, b.isbn, b.category].join(" "));
  rows.sort((a, b) => fold(a.title_sort || a.title).localeCompare(fold(b.title_sort || b.title)));
  state.books = rows;
}

async function refreshBook(id) {
  const row = must(await sb.from("catalog").select("*").eq("id", id).maybeSingle());
  const i = state.books.findIndex((b) => b.id === id);
  if (row) {
    row._search = fold([row.title, row.authors, row.series, row.isbn, row.category].join(" "));
    if (i >= 0) state.books[i] = row; else state.books.push(row);
  } else if (i >= 0) {
    state.books.splice(i, 1);
  }
}

async function loadMembers() {
  state.members = must(await sb.from("members").select("id,name,active").order("name"));
}

const book = (id) => state.books.find((b) => b.id === Number(id));

function setMe(m) {
  state.me = m;
  if (m) localStorage.setItem(ME_KEY, JSON.stringify(m));
  else localStorage.removeItem(ME_KEY);
}

// ---------------------------------------------------------------- actions

async function checkout(b) {
  if (!state.me) { rememberPlace(); location.hash = "#/who"; return; }
  if (await run(async () => {
    must(await sb.rpc("checkout", { p_book_id: b.id, p_member_id: state.me.id }));
    await refreshBook(b.id);
  }, `Checked out to ${state.me.name}. Enjoy it!`)) render();
}

async function returnLoan(b) {
  if (await run(async () => {
    must(await sb.rpc("return_loan", { p_loan_id: b.loan_id }));
    await refreshBook(b.id);
  }, "Thanks! Put it in the return bin.")) render();
}

async function cancelCheckout(b) {
  if (await run(async () => {
    must(await sb.rpc("cancel_checkout", { p_loan_id: b.loan_id }));
    await refreshBook(b.id);
  }, "Checkout undone.")) render();
}

async function reshelve(b) {
  if (await run(async () => {
    must(await sb.rpc("reshelve", { p_loan_id: b.loan_id }));
    await refreshBook(b.id);
  }, "Back on the shelf.")) render();
}

// Buttons for a book, depending on its status and who's looking.
function actionsFor(b, { big = false } = {}) {
  const cls = big ? "btn big" : "btn";
  const out = [];
  if (b.status === "on_shelf") {
    out.push(`<button class="${cls}" data-act="checkout" data-id="${b.id}">
      Check out${state.me ? ` to ${h(state.me.name)}` : ""}</button>`);
  } else if (b.status === "checked_out") {
    const mine = state.me && b.member_id === state.me.id;
    out.push(`<button class="${cls}" data-act="return" data-id="${b.id}">
      ${mine ? "I've put it in the return bin" : "Mark as returned to the bin"}</button>`);
    if (mine && daysSince(b.checked_out_at) === 0 &&
        Date.now() - new Date(b.checked_out_at) < 15 * 60000) {
      out.push(`<button class="btn ghost" data-act="cancel" data-id="${b.id}">Undo checkout</button>`);
    }
  }
  if (state.librarian && b.status !== "on_shelf") {
    out.push(`<button class="btn ${b.status === "in_bin" ? (big ? "big" : "") : "ghost"}"
      data-act="reshelve" data-id="${b.id}">Reshelved</button>`);
  }
  return out.join("");
}

const ACTIONS = { checkout, return: returnLoan, cancel: cancelCheckout, reshelve };

app.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (!btn || !ACTIONS[btn.dataset.act]) return;
  e.preventDefault();
  const b = book(btn.dataset.id);
  if (b) { btn.disabled = true; ACTIONS[btn.dataset.act](b); }
});

// --------------------------------------------------------------- scanning

async function scanAndOpen() {
  const code = await scanBarcode();
  if (code) location.hash = `#/isbn/${encodeURIComponent(toIsbn13(code))}`;
}
document.getElementById("scanTab").onclick = scanAndOpen;

// ---------------------------------------------------------------- screens

function viewSetup() {
  app.innerHTML = `<section class="card narrow">
    <h1>Almost there</h1>
    <p>Fill in <code>site/config.js</code> with your Supabase project's URL and
    publishable key. The README walks through it.</p></section>`;
}

function viewSignIn() {
  app.innerHTML = `<section class="card narrow">
    <h1>${h(config.libraryName)}</h1>
    <p class="muted">Enter the church library passcode.</p>
    <form id="pass">
      <label>Passcode<input name="pass" type="password" autocomplete="current-password" required></label>
      <button class="btn big">Open the library</button>
    </form>
    <details class="librarian-login">
      <summary>Librarian sign-in</summary>
      <form id="lib">
        <label>Email<input name="email" type="email" autocomplete="username" required></label>
        <label>Password<input name="pass" type="password" autocomplete="current-password" required></label>
        <button class="btn">Sign in</button>
      </form>
    </details></section>`;
  const signIn = async (email, password, btn) => {
    btn.disabled = true;
    const { error } = await sb.auth.signInWithPassword({ email, password });
    btn.disabled = false;
    if (error) {
      toast(/invalid/i.test(error.message) ? "That didn't match. Try again." : errText(error), "bad");
      return;
    }
    await afterSignIn();
  };
  app.querySelector("#pass").onsubmit = (e) => {
    e.preventDefault();
    signIn(config.memberEmail, e.target.pass.value, e.submitter);
  };
  app.querySelector("#lib").onsubmit = (e) => {
    e.preventDefault();
    signIn(e.target.email.value.trim(), e.target.pass.value, e.submitter);
  };
}

function viewWho() {
  const list = (state.members || []).filter((m) => m.active);
  app.innerHTML = `<section class="card narrow">
    <h1>Who are you?</h1>
    <p class="muted">This phone will remember your name. Tap your name at the top to change it.</p>
    <input id="whoSearch" type="search" placeholder="Find your name" autocomplete="off">
    <ul class="names" id="names"></ul>
    <form id="addMe" class="row">
      <input name="name" placeholder="Not listed? Type your name" required maxlength="80">
      <button class="btn">Add me</button>
    </form>
    <p class="muted small signout">${state.librarian ? `Librarian: ${h(state.session.user.email)} · ` : ""}<a href="#/signout">Sign out of the library on this device</a></p>
    </section>`;
  const names = app.querySelector("#names");
  const draw = (q) => {
    const f = fold(q);
    const hits = list.filter((m) => fold(m.name).includes(f));
    names.innerHTML = hits.map((m) =>
      `<li><button class="name" data-id="${m.id}">${h(m.name)}</button></li>`).join("")
      || `<li class="muted">No match. Add your name below.</li>`;
  };
  draw("");
  app.querySelector("#whoSearch").oninput = (e) => draw(e.target.value);
  names.onclick = (e) => {
    const b = e.target.closest("[data-id]");
    if (!b) return;
    const m = list.find((x) => x.id === Number(b.dataset.id));
    setMe({ id: m.id, name: m.name });
    goBack();
  };
  app.querySelector("#addMe").onsubmit = async (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    let id;
    if (await run(async () => {
      id = must(await sb.rpc("add_member", { p_name: name }));
      await loadMembers();
    })) {
      const m = state.members.find((x) => x.id === id);
      setMe({ id, name: m?.name || name });
      goBack();
    }
  };
}

function goBack() {
  const next = sessionStorage.getItem("library.next") || "#/";
  sessionStorage.removeItem("library.next");
  location.hash = next;
  render();
}

function bookRow(b) {
  const who = b.status === "checked_out" && b.member_name ? ` · ${h(b.member_name)}` : "";
  return `<li><a class="book" href="#/book/${b.id}">
    <span class="t">${h(b.title)}</span>
    <span class="a">${h(b.authors || "Unknown author")}</span>
    <span class="m">${pill(b.status)}<span class="muted">${h(b.category || "")}${who}</span></span>
  </a></li>`;
}

function viewCatalog() {
  const cats = [...new Set(state.books.map((b) => b.category).filter(Boolean))].sort();
  app.innerHTML = `<section class="search">
    <input id="q" type="search" placeholder="Search title, author, series or ISBN"
           value="${h(state.query)}" autocomplete="off" aria-label="Search">
    <div class="row filters">
      <select id="cat" aria-label="Category">
        <option value="">All categories</option>
        ${cats.map((c) => `<option ${c === state.category ? "selected" : ""}>${h(c)}</option>`).join("")}
      </select>
      <label class="check"><input type="checkbox" id="avail" ${state.availableOnly ? "checked" : ""}> On the shelf</label>
    </div>
  </section>
  <p class="muted count" id="count"></p>
  <ul class="books" id="list"></ul>
  <div class="center"><button class="btn ghost" id="more" hidden>Show more</button></div>`;

  const draw = () => {
    const words = fold(state.query).split(/\s+/).filter(Boolean);
    const hits = state.books.filter((b) =>
      (!state.category || b.category === state.category) &&
      (!state.availableOnly || b.status === "on_shelf") &&
      words.every((w) => b._search.includes(w)));
    app.querySelector("#count").textContent =
      `${hits.length} ${hits.length === 1 ? "book" : "books"}`;
    app.querySelector("#list").innerHTML = hits.slice(0, state.shown).map(bookRow).join("");
    app.querySelector("#more").hidden = hits.length <= state.shown;
  };
  draw();
  app.querySelector("#q").oninput = (e) => { state.query = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#cat").onchange = (e) => { state.category = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#avail").onchange = (e) => { state.availableOnly = e.target.checked; state.shown = PAGE; draw(); };
  app.querySelector("#more").onclick = () => { state.shown += PAGE * 2; draw(); };
}

function statusLine(b) {
  if (b.status === "checked_out") {
    return `Checked out by <strong>${h(b.member_name)}</strong> on ${fmtDate(b.checked_out_at)}`;
  }
  if (b.status === "in_bin") return `Returned ${fmtDate(b.returned_at)}, waiting to be reshelved`;
  return b.shelf ? `On the shelf: ${h(b.shelf)}` : "Available";
}

function viewBook(id) {
  const b = book(id);
  if (!b) { app.innerHTML = `<section class="card"><p>That book isn't in the catalog.</p><a href="#/">Back to the catalog</a></section>`; return; }
  const copies = state.books.filter((x) => x.isbn && x.isbn === b.isbn && x.id !== b.id);
  const facts = [
    ["Published", b.publication || b.year], ["Category", b.category],
    ["Series", b.series], ["Shelf", b.shelf], ["Format", b.format],
    ["Language", b.language], ["ISBN", b.isbn], ["Dewey", b.ddc], ["Notes", b.notes],
  ].filter(([, v]) => v);
  app.innerHTML = `<section class="card">
    <a href="#/" class="back">← Catalog</a>
    <h1>${h(b.title)}</h1>
    <p class="author">${h(b.authors || "Unknown author")}</p>
    <div class="status">${pill(b.status)} <span>${statusLine(b)}</span></div>
    <div class="actions">${actionsFor(b, { big: true })}</div>
    <dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${h(v)}</dd>`).join("")}</dl>
    ${copies.length ? `<h2>Other copies</h2><ul class="books">${copies.map(bookRow).join("")}</ul>` : ""}
    ${state.librarian ? `<p><a class="btn ghost" href="#/edit/${b.id}">Edit this book</a></p>` : ""}
  </section>`;
}

// What a scanned barcode shows: the matching copies, with the one button
// you most likely want first.
function viewIsbn(code) {
  const isbn = toIsbn13(decodeURIComponent(code));
  const copies = state.books.filter((b) => b.isbn === isbn);
  if (!copies.length) {
    app.innerHTML = `<section class="card">
      <h1>Not in the catalog</h1>
      <p>No book with ISBN <strong>${h(isbn)}</strong>.</p>
      <p class="muted">Some books carry a store barcode instead of their ISBN. Try the
      ISBN printed on the copyright page, or search by title.</p>
      <div class="actions">
        <button class="btn big" id="again">Scan again</button>
        <a class="btn ghost" href="#/">Search by title</a>
        ${state.librarian ? `<a class="btn ghost" href="#/add?isbn=${encodeURIComponent(isbn)}">Add this book</a>` : ""}
      </div></section>`;
    app.querySelector("#again").onclick = scanAndOpen;
    return;
  }
  const mine = copies.find((b) => b.status === "checked_out" && state.me && b.member_id === state.me.id);
  const free = copies.find((b) => b.status === "on_shelf");
  const binned = copies.filter((b) => b.status === "in_bin");
  const first = mine || free || copies[0];
  let primary = "";
  if (mine) primary += actionsFor(mine, { big: true });
  if (free && !mine) primary += actionsFor(free, { big: true });
  if (state.librarian) for (const b of binned) primary += actionsFor(b, { big: true });
  if (!primary) primary = `<p>${statusLine(first)}</p>${actionsFor(first, { big: true })}`;

  app.innerHTML = `<section class="card">
    <h1>${h(first.title)}</h1>
    <p class="author">${h(first.authors || "Unknown author")}</p>
    <div class="actions">${primary}</div>
    <h2>${copies.length === 1 ? "This copy" : `${copies.length} copies`}</h2>
    <ul class="books">${copies.map(bookRow).join("")}</ul>
    <div class="actions"><button class="btn ghost" id="again">Scan another book</button></div>
  </section>`;
  app.querySelector("#again").onclick = scanAndOpen;
}

function viewMine() {
  if (!state.me) { rememberPlace(); location.hash = "#/who"; return; }
  const mine = state.books.filter((b) => b.member_id === state.me.id && b.status === "checked_out")
    .sort((a, b) => a.checked_out_at.localeCompare(b.checked_out_at));
  app.innerHTML = `<section class="card">
    <h1>My books</h1>
    <p class="muted">Checked out to ${h(state.me.name)}.
      Done with one? Put it in the return bin and tap the button.</p>
    ${mine.length ? `<ul class="loans">${mine.map((b) => `<li>
        <a href="#/book/${b.id}" class="t">${h(b.title)}</a>
        <span class="muted">${h(b.authors || "")} · since ${fmtDate(b.checked_out_at)}</span>
        <div class="actions">${actionsFor(b)}</div></li>`).join("")}</ul>`
      : `<p class="empty">You have no books checked out.</p>`}
  </section>`;
}

// --------------------------------------------------------------- librarian

function viewAdmin() {
  if (!state.librarian) { location.hash = "#/"; return; }
  const bin = state.books.filter((b) => b.status === "in_bin")
    .sort((a, b) => a.returned_at.localeCompare(b.returned_at));
  const out = state.books.filter((b) => b.status === "checked_out")
    .sort((a, b) => a.checked_out_at.localeCompare(b.checked_out_at));
  const loanRow = (b, extra) => `<li>
    <a href="#/book/${b.id}" class="t">${h(b.title)}</a>
    <span class="muted">${extra}</span>
    <div class="actions">${actionsFor(b)}</div></li>`;
  app.innerHTML = `<section class="card">
    <div class="row spread"><h1>Librarian</h1>
      <span><a class="btn" href="#/add">Add a book</a></span></div>
    <p class="muted">Tip: tap <strong>Scan</strong> on a book from the bin to reshelve it.</p>

    <h2>Return bin <span class="count-badge">${bin.length}</span></h2>
    ${bin.length ? `<ul class="loans">${bin.map((b) => loanRow(b,
      `${h(b.member_name)} · returned ${fmtDate(b.returned_at)}`)).join("")}</ul>
      <button class="btn ghost" id="allBin">Reshelve all ${bin.length}</button>`
      : `<p class="empty">The bin is empty.</p>`}

    <h2>Checked out <span class="count-badge">${out.length}</span></h2>
    ${out.length ? `<ul class="loans">${out.map((b) => loanRow(b,
      `${h(b.member_name)} · ${daysSince(b.checked_out_at)} days`)).join("")}</ul>`
      : `<p class="empty">Nothing is checked out.</p>`}

    <h2>Members</h2>
    <form id="addMember" class="row">
      <input name="name" placeholder="New member's name" required maxlength="80">
      <button class="btn">Add</button>
    </form>
    <ul class="members">${state.members.map((m) => `<li class="${m.active ? "" : "inactive"}">
      <span>${h(m.name)}</span>
      <span class="row">
        <button class="btn small ghost" data-rename="${m.id}">Rename</button>
        <button class="btn small ghost" data-toggle="${m.id}">${m.active ? "Hide" : "Restore"}</button>
      </span></li>`).join("")}</ul>

    <h2>Downloads</h2>
    <p class="muted">Members and loan history live only in Supabase. Download a copy now and then.</p>
    <div class="actions">
      <button class="btn ghost" data-dl="books">Books (CSV)</button>
      <button class="btn ghost" data-dl="members">Members (CSV)</button>
      <button class="btn ghost" data-dl="loans">Loan history (CSV)</button>
    </div>
    <p class="muted small">Signed in as ${h(state.session.user.email)}</p>
  </section>`;

  app.querySelector("#allBin")?.addEventListener("click", async (e) => {
    if (!confirm(`Mark all ${bin.length} books in the bin as reshelved?`)) return;
    e.target.disabled = true;
    await run(async () => {
      for (const b of bin) must(await sb.rpc("reshelve", { p_loan_id: b.loan_id }));
      await loadBooks();
    }, "All reshelved.");
    render();
  });
  app.querySelector("#addMember").onsubmit = async (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    if (await run(async () => {
      must(await sb.from("members").insert({ name }));
      await loadMembers();
    }, `Added ${name}.`)) render();
  };
  app.querySelectorAll("[data-rename]").forEach((btn) => btn.onclick = async () => {
    const m = state.members.find((x) => x.id === Number(btn.dataset.rename));
    const name = prompt("New name", m.name)?.trim();
    if (!name || name === m.name) return;
    if (await run(async () => {
      must(await sb.from("members").update({ name }).eq("id", m.id));
      await Promise.all([loadMembers(), loadBooks()]);
      if (state.me?.id === m.id) setMe({ id: m.id, name });
    }, "Renamed.")) render();
  });
  app.querySelectorAll("[data-toggle]").forEach((btn) => btn.onclick = async () => {
    const m = state.members.find((x) => x.id === Number(btn.dataset.toggle));
    if (await run(async () => {
      must(await sb.from("members").update({ active: !m.active }).eq("id", m.id));
      await loadMembers();
    }, m.active ? `${m.name} is hidden from the name list.` : `${m.name} is back on the list.`)) render();
  });
  app.querySelectorAll("[data-dl]").forEach((btn) => btn.onclick = () => run(() => download(btn.dataset.dl)));
}

function csv(rows, cols) {
  const cell = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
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
    const rows = await fetchAll("books", "*");
    text = csv(rows, ["id", "title", "authors", "author_sort", "isbn", "publication", "year",
      "ddc", "category", "shelf", "language", "series", "format", "notes",
      "lt_books_id", "copy_number", "withdrawn_at", "created_at"]);
  } else if (what === "members") {
    text = csv(await fetchAll("members", "*"), ["id", "name", "active", "created_at"]);
  } else {
    const rows = (await fetchAll("loans", "id,checked_out_at,returned_at,reshelved_at,book_id,books(title),member_id,members(name)"))
      .map((r) => ({ ...r, title: r.books?.title, member: r.members?.name }));
    text = csv(rows, ["id", "book_id", "title", "member_id", "member", "checked_out_at", "returned_at", "reshelved_at"]);
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = `library-${what}-${new Date().toISOString().slice(0, 10)}.csv`;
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
        publication: [pub, year && `(${year})`, d.number_of_pages && `${d.number_of_pages} pages`]
          .filter(Boolean).join(" ").replace(") ", "), "),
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
        publication: [v.publisher, year && `(${year})`].filter(Boolean).join(" "),
        year,
        ddc: "",
        language: { en: "English", tr: "Turkish", de: "German", fr: "French" }[v.language] || "",
      };
    }
  } catch { /* nothing found */ }
  return null;
}

const FIELDS = [
  ["title", "Title", true], ["authors", "Authors (First Last, comma separated)"],
  ["author_sort", "Sort author as (Last, First)"], ["isbn", "ISBN"],
  ["publication", "Publisher and date"], ["year", "Year"], ["category", "Category"],
  ["ddc", "Dewey number"], ["shelf", "Shelf"], ["series", "Series"],
  ["language", "Language"], ["format", "Format"], ["notes", "Notes"],
];

function viewForm(id, params) {
  if (!state.librarian) { location.hash = "#/"; return; }
  const editing = id ? book(id) : null;
  if (id && !editing) { app.innerHTML = `<section class="card"><p>Book not found.</p></section>`; return; }
  const b = editing || { isbn: params.get("isbn") || "", language: "English" };
  const cats = [...new Set(state.books.map((x) => x.category).filter(Boolean))].sort();
  app.innerHTML = `<section class="card">
    <a href="${editing ? `#/book/${editing.id}` : "#/admin"}" class="back">← Back</a>
    <h1>${editing ? "Edit book" : "Add a book"}</h1>
    ${editing ? "" : `<p class="muted">Scan the barcode to fill in the details, then check them.</p>
      <button type="button" class="btn big" id="scanIsbn">Scan barcode</button>`}
    <form id="bookForm" class="form">
      ${FIELDS.map(([k, label, req]) => k === "isbn" ? `
        <label>${label}<span class="row">
          <input name="isbn" inputmode="numeric" value="${h(b.isbn)}">
          <button type="button" class="btn ghost" id="lookup">Look up</button></span></label>`
      : k === "notes" ? `<label>${label}<textarea name="notes" rows="2">${h(b.notes)}</textarea></label>`
      : `<label>${label}<input name="${k}" value="${h(b[k])}" ${req ? "required" : ""}
          ${k === "category" ? 'list="cats"' : ""} ${k === "year" ? 'inputmode="numeric"' : ""}></label>`).join("")}
      <datalist id="cats">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist>
      ${editing ? "" : `<label>Number of copies<input name="copies" type="number" min="1" max="20" value="1"></label>`}
      <div class="actions">
        <button class="btn big">${editing ? "Save changes" : "Add to catalog"}</button>
        ${editing ? `<button type="button" class="btn ghost danger" id="remove">Remove from catalog</button>` : ""}
      </div>
    </form></section>`;

  const form = app.querySelector("#bookForm");
  const fill = (d) => {
    for (const [k, v] of Object.entries(d)) {
      if (v && form.elements[k] && !form.elements[k].value) form.elements[k].value = v;
    }
    if (d.ddc && !form.elements.category.value) form.elements.category.value = categoryFor(d.ddc);
  };
  const doLookup = async () => {
    const isbn = toIsbn13(form.elements.isbn.value);
    if (!/^\d{13}$/.test(isbn)) { toast("That doesn't look like an ISBN.", "bad"); return; }
    form.elements.isbn.value = isbn;
    const dupes = state.books.filter((x) => x.isbn === isbn && x.id !== editing?.id);
    if (dupes.length) toast(`Already in the catalog (${dupes.length} ${dupes.length === 1 ? "copy" : "copies"}). Adding another copy.`);
    if (dupes.length && !editing) {
      const d = dupes[0];
      fill(Object.fromEntries(FIELDS.map(([k]) => [k, d[k]]).filter(([k]) => k !== "notes")));
      return;
    }
    toast("Looking it up…");
    const found = await lookupIsbn(isbn);
    if (found) { fill(found); toast("Found it. Check the details.", "ok"); }
    else toast("No details found online. Please type them in.", "bad");
  };
  app.querySelector("#lookup").onclick = doLookup;
  app.querySelector("#scanIsbn")?.addEventListener("click", async () => {
    const code = await scanBarcode({ prompt: "Scan the barcode of the book to add." });
    if (!code) return;
    form.elements.isbn.value = code;
    if (!form.elements.title.value) doLookup();
  });
  if (!editing && b.isbn) doLookup();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const row = {};
    for (const [k] of FIELDS) {
      const v = form.elements[k].value.trim();
      row[k] = v === "" ? null : v;
    }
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
      }, n === 1 ? "Added to the catalog." : `Added ${n} copies.`)) {
        location.hash = `#/book/${added[0].id}`;
      }
    }
    e.submitter.disabled = false;
  };

  app.querySelector("#remove")?.addEventListener("click", async () => {
    if (editing.status !== "on_shelf") { toast("Reshelve it first, then remove it.", "bad"); return; }
    if (!confirm(`Remove "${editing.title}" from the catalog?`)) return;
    if (await run(async () => {
      const { error } = await sb.from("books").delete().eq("id", editing.id);
      if (error?.code === "23503") {
        // It has loan history: keep the record but hide it.
        must(await sb.from("books").update({ withdrawn_at: new Date().toISOString() }).eq("id", editing.id));
      } else if (error) throw error;
      await refreshBook(editing.id);
    }, "Removed.")) location.hash = "#/";
  });
}

// ----------------------------------------------------------------- router

function updateChrome() {
  const signedIn = !!state.session;
  document.getElementById("tabs").hidden = !signedIn;
  document.getElementById("adminTab").hidden = !state.librarian;
  const who = document.getElementById("who");
  who.hidden = !signedIn;
  who.textContent = state.me ? state.me.name : "Choose your name";
  const route = location.hash.split("/")[1] || "";
  document.querySelectorAll("#tabs [data-tab]").forEach((a) => {
    const tab = a.dataset.tab;
    a.classList.toggle("on", (tab === "catalog" && (route === "" || route === "book")) ||
      tab === route || (tab === "admin" && (route === "add" || route === "edit")));
  });
}

document.getElementById("who").onclick = () => {
  if (!state.session) return;
  rememberPlace();
  location.hash = "#/who";
};

function rememberPlace() {
  const here = location.hash || "#/";
  if (!here.startsWith("#/who")) sessionStorage.setItem("library.next", here);
}

function render() {
  updateChrome();
  if (config.supabaseUrl.includes("YOUR-PROJECT")) return viewSetup();
  if (!state.session) return viewSignIn();
  if (!state.books || !state.members) { app.innerHTML = `<p class="muted center pad">Loading…</p>`; return; }
  const [path, query = ""] = (location.hash.slice(1) || "/").split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(query);
  if (!state.me && parts[0] !== "who" && !state.librarian) {
    rememberPlace();
    location.hash = "#/who";
    return;
  }
  window.scrollTo(0, 0);
  switch (parts[0]) {
    case undefined: return viewCatalog();
    case "who": return viewWho();
    case "book": return viewBook(parts[1]);
    case "isbn": return viewIsbn(parts[1] || "");
    case "mine": return viewMine();
    case "admin": return viewAdmin();
    case "add": return viewForm(null, params);
    case "edit": return viewForm(parts[1], params);
    case "signout":
      sb.auth.signOut().then(() => { location.hash = "#/"; });
      return;
    default: location.hash = "#/";
  }
}

async function afterSignIn() {
  document.getElementById("toast").className = "toast";
  const { data } = await sb.auth.getSession();
  state.session = data.session;
  if (!state.session) return render();
  render();
  try {
    const [lib] = await Promise.all([sb.rpc("is_librarian"), loadBooks(), loadMembers()]);
    state.librarian = !!lib.data;
    if (state.me && !state.members.some((m) => m.id === state.me.id && m.active)) setMe(null);
  } catch (e) {
    app.innerHTML = `<section class="card narrow"><p>${h(errText(e))}</p>
      <button class="btn" onclick="location.reload()">Try again</button></section>`;
    return;
  }
  render();
}

sb.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_OUT") {
    Object.assign(state, { session: null, librarian: false, books: null, members: null,
      query: "", category: "", availableOnly: false, shown: PAGE });
    render();
  } else if (session) {
    state.session = session;
  }
});

window.addEventListener("hashchange", render);
document.title = config.libraryName;
document.getElementById("brand").textContent = config.libraryName;
if (config.supabaseUrl.includes("YOUR-PROJECT")) render(); else afterSignIn();
