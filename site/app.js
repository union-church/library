import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm";
import config from "./config.js?v=__V__";
import { scanBarcode, scanMany } from "./scanner.js?v=__V__";

const sb = createClient(config.supabaseUrl, config.supabaseKey);
const app = document.getElementById("app");
const EMAIL_KEY = "uci-library.email";
const PAGE = 40;
const VERSION = "__N__ (__V__)"; // stamped on deploy: run number and commit

const state = {
  email: localStorage.getItem(EMAIL_KEY) || "",
  mine: new Map(),     // book_id -> loan, for the remembered email
  librarian: false,
  session: null,
  books: null,         // one row per copy, from the public catalog
  titles: [],          // copies grouped by title
  loans: new Map(),    // book_id -> open loan with borrower email (librarians only)
  reviews: new Map(),  // book_id -> {tier, concern}; the library's private review (librarians only)
  review: "",          // librarian filter: "", "any", "1", "2", "none"
  dist: "",            // librarian filter: "", "in", "out"
  query: "", category: "", availableOnly: false, sortBy: "title", shown: PAGE,
};

// ---------------------------------------------------------------- helpers

const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const fmtDate = (iso) => iso ? new Date(iso).toLocaleDateString(undefined,
  { day: "numeric", month: "short", year: "numeric" }) : "";
const fold = (s) => String(s || "").toLocaleLowerCase("en")
  .replace(/ı/g, "i").normalize("NFD").replace(/[̀-ͯ]/g, "");
const isOut = (b) => b.status === "checked_out";
const isOverdue = (b) => isOut(b) && b.due_at && new Date(b.due_at) < new Date();
const dueText = (b) => isOverdue(b) ? `overdue since ${fmtDate(b.due_at)}` : `due ${fmtDate(b.due_at)}`;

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

// "Knowing God: A Study (Classics Series)" -> main, subtitle, series
function splitTitle(full) {
  let t = String(full || "").trim();
  const extras = [];
  let m;
  while ((m = /^(.*\S)\s*\(([^()]*)\)$/.exec(t)) && m[1].length > 3) { extras.unshift(m[2]); t = m[1]; }
  const i = t.indexOf(": ");
  return {
    main: i > 0 ? t.slice(0, i) : t,
    sub: i > 0 ? t.slice(i + 2) : "",
    extra: extras.join(", "),
  };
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

// ----------------------------------------------------------------- covers

const BLANKS = ["#ebe6dc", "#e1e7e2", "#e4e1ea", "#eee6dd", "#dfe5ea", "#e9e4e4"];
function blankCover(t) {
  let n = 0;
  for (const c of t.main) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return `<div class="cover blank" style="background:${BLANKS[n % BLANKS.length]}">
    <span>${h(t.main)}</span><small>${h(t.authorShort)}</small></div>`;
}
function cover(t) {
  if (!t.cover) return blankCover(t);
  return `<div class="cover"><img src="${h(t.cover)}" alt="" loading="lazy" decoding="async"
    data-blank="${h(blankCover(t))}"></div>`;
}
// A cover that fails to load becomes the stand-in.
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img.tagName === "IMG" && img.dataset.blank) img.parentElement.outerHTML = img.dataset.blank;
}, true);
// Open Library and Google answer some missing covers with a tiny image.
document.addEventListener("load", (e) => {
  const img = e.target;
  if (img.tagName === "IMG" && img.dataset.blank && img.naturalWidth < 20) img.parentElement.outerHTML = img.dataset.blank;
}, true);

// ------------------------------------------------------------------- data

const keyOf = (b) => fold(b.title) + "|" + fold(b.author_sort || b.authors);

function regroup() {
  const map = new Map();
  for (const b of state.books) {
    const k = keyOf(b);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(b);
  }
  state.titles = [...map.entries()].map(([key, copies]) => {
    copies.sort((a, b) => a.id - b.id);
    const first = copies.find((c) => c.cover_url) || copies[0];
    const t = splitTitle(first.title);
    return {
      key, copies, ...t,
      authors: first.authors || "",
      authorShort: String(first.authors || "").split(",")[0],
      cover: first.cover_url,
      category: first.category,
      series: first.series || t.extra,
      sort: fold(first.title_sort || first.title),
      addedAt: copies.reduce((m, c) => ((c.created_at || "") > m ? c.created_at : m), ""),
      lastId: Math.max(...copies.map((c) => c.id)),
      authorKey: fold(first.author_sort || authorSort(first.authors) || "\uffff"),
      _s: fold([first.title, first.authors, first.series, first.category,
        ...copies.map((c) => c.isbn)].join(" ")),
    };
  }).sort((a, b) => a.sort.localeCompare(b.sort));
}

async function loadBooks() {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const data = must(await sb.from("catalog").select("*").order("id").range(from, from + 999));
    rows.push(...data);
    if (data.length < 1000) break;
  }
  state.books = rows;
  regroup();
}

async function refreshBook(id) {
  const row = must(await sb.from("catalog").select("*").eq("id", id).maybeSingle());
  const i = state.books.findIndex((b) => b.id === id);
  if (row) { if (i >= 0) state.books[i] = row; else state.books.push(row); }
  else if (i >= 0) state.books.splice(i, 1);
  regroup();
}

async function loadMine() {
  state.mine = new Map();
  if (!state.email) return;
  for (const l of must(await sb.rpc("my_loans", { p_email: state.email }))) state.mine.set(l.book_id, l);
}

async function loadLoans() {
  state.loans = new Map();
  if (!state.librarian) return;
  const rows = must(await sb.from("loans")
    .select("book_id,borrower_email,checked_out_at,due_at,returned_at").is("reshelved_at", null));
  for (const l of rows) state.loans.set(l.book_id, l);
}

async function loadReviews() {
  state.reviews = new Map();
  if (!state.librarian) return;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("book_reviews").select("book_id,tier,concern")
      .order("book_id").range(from, from + 999);
    if (error) return;
    for (const r of data) state.reviews.set(r.book_id, r);
    if (data.length < 1000) break;
  }
}
const tierOf = (t) => {
  let m = 0;
  for (const c of t.copies) { const r = state.reviews.get(c.id); if (r && (!m || r.tier < m)) m = r.tier; }
  return m;
};
const concernOf = (t) => {
  for (const c of t.copies) { const r = state.reviews.get(c.id); if (r && r.concern) return r.concern; }
  return "";
};
const pulledOf = (t) => t.copies.filter((c) => c.in_distribution === false).length;
const distMatch = (t) => state.dist === "out" ? pulledOf(t) > 0 : pulledOf(t) === 0;
const reviewMatch = (t) => {
  const m = tierOf(t);
  return state.review === "any" ? m > 0 : state.review === "none" ? m === 0 : m === Number(state.review);
};

const book = (id) => state.books.find((b) => b.id === Number(id));
const titleOf = (b) => state.titles.find((t) => t.key === keyOf(b));

function rememberEmail(email) {
  state.email = email.trim().toLowerCase();
  localStorage.setItem(EMAIL_KEY, state.email);
}

async function togglePull(b) {
  const back = b.in_distribution === false;
  await run(async () => {
    must(await sb.from("books").update({ in_distribution: back }).eq("id", b.id));
    await refreshBook(b.id);
  }, back ? "Back in distribution." : "Taken out of distribution.");
  render();
}

async function afterChange(id) {
  await Promise.all([refreshBook(id), loadMine(), loadLoans()]);
}

// ---------------------------------------------------------------- actions

// Prefer a copy on the shelf over one waiting in the return bin.
const freeCopy = (copies) => copies.find((c) => c.status === "on_shelf") || copies.find((c) => c.status === "in_bin");
// The copy being returned: the remembered borrower's, else the only one out.
// With several out and no remembered match, the borrower gives their email.
const returnCopy = (copies) => copies.find((c) => isOut(c) && state.mine.has(c.id))
  || (copies.filter(isOut).length === 1 ? copies.find(isOut) : null);

async function checkout(copies, email) {
  const b = freeCopy(copies);
  if (!b) { flash("No copy is available right now.", true); return; }
  let due;
  if (await run(async () => {
    due = must(await sb.rpc("checkout", { p_book_id: b.id, p_email: email }));
    rememberEmail(email);
    await afterChange(b.id);
  })) {
    flash(`Checked out. Due back ${fmtDate(due)}.`);
    render();
  }
}

async function returnBook(copies) {
  const b = returnCopy(copies);
  if (!b) return;
  if (await run(async () => {
    must(await sb.rpc("return_book", { p_book_id: b.id }));
    await afterChange(b.id);
  }, "Returned. Please put it in the return bin in the office.")) render();
}

async function returnByEmail(copies, email) {
  let id;
  if (await run(async () => {
    id = must(await sb.rpc("return_by_email", { p_book_ids: copies.filter(isOut).map((c) => c.id), p_email: email }));
    rememberEmail(email);
    await afterChange(id);
  }, "Returned. Please put it in the return bin in the office.")) render();
}

async function reshelve(b) {
  if (await run(async () => {
    must(await sb.rpc("reshelve", { p_book_id: b.id }));
    await afterChange(b.id);
  }, "Reshelved.")) render();
}

// Check out / return controls for a set of copies.
function controls(copies) {
  const free = freeCopy(copies);
  const out = copies.some(isOut);
  let html = "";
  if (free) {
    html += `<form class="checkout" data-checkout>
      <label for="email">Your email</label>
      <div class="row">
        <input id="email" name="email" type="email" autocomplete="email" required value="${h(state.email)}">
        <button class="btn">Check out</button>
      </div>
      <p class="quiet small">3-week loan. We'll email you before it's due.</p>
    </form>`;
  }
  if (out && returnCopy(copies)) {
    html += `<div class="actions"><button class="btn ${free ? "plain" : ""}" data-act="return">Return</button>
      <span class="quiet small">then put it in the return bin</span></div>`;
  } else if (out) {
    html += `<form class="checkout" data-return>
      <label for="return-email">Returning it? Enter the email you checked it out with</label>
      <div class="row">
        <input id="return-email" name="email" type="email" autocomplete="email" required value="${h(state.email)}">
        <button class="btn ${free ? "plain" : ""}">Return</button>
      </div>
      <p class="quiet small">${copies.filter(isOut).length} copies are out, so we need to know whose. Then put it in the return bin.</p>
    </form>`;
  }
  return html;
}

let current = [];   // the copies the page is about, for the controls above

app.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  e.preventDefault();
  el.disabled = true;
  if (el.dataset.act === "return") returnBook(current);
  else if (el.dataset.act === "reshelve") reshelve(book(el.dataset.id));
  else if (el.dataset.act === "pull") togglePull(book(el.dataset.id));
  else if (el.dataset.act === "forget") { localStorage.removeItem(EMAIL_KEY); state.email = ""; state.mine = new Map(); render(); }
});

app.addEventListener("submit", (e) => {
  const act = e.target.matches("[data-checkout]") ? checkout : e.target.matches("[data-return]") ? returnByEmail : null;
  if (!act) return;
  e.preventDefault();
  e.submitter.disabled = true;
  act(current, e.target.email.value).finally(() => { e.submitter.disabled = false; });
});

// --------------------------------------------------------------- scanning

async function scanAndOpen() {
  const code = await scanBarcode();
  if (code) location.hash = `#/isbn/${encodeURIComponent(toIsbn13(code))}`;
}
document.getElementById("scan").onclick = scanAndOpen;

// ---------------------------------------------------------------- screens

function availability(copies) {
  const n = copies.length;
  const free = copies.filter((c) => !isOut(c)).length;
  const nextDue = copies.filter(isOut).map((c) => c.due_at).sort()[0];
  if (n === 1) return free ? `<span class="ok">Available</span>` : `Checked out · ${dueText(copies[0])}`;
  if (free) return `<span class="ok">${free} of ${n} copies available</span>`;
  return `All ${n} copies checked out · next due ${fmtDate(nextDue)}`;
}

function titleItem(t) {
  return `<li><a class="entry" href="#/book/${t.copies[0].id}">
    ${cover(t)}
    <span class="text">
      <span class="title">${h(t.main)}</span>
      ${t.sub ? `<span class="subtitle">${h(t.sub)}</span>` : ""}
      <span class="author">${h(t.authors || "Unknown author")}</span>
      ${state.librarian && tierOf(t) ? `<span class="tier t${tierOf(t)}">Tier ${tierOf(t)}</span>` : ""}
      ${state.librarian && pulledOf(t) ? `<span class="tier pulled">${pulledOf(t) === t.copies.length ? "Not in distribution" : `${pulledOf(t)} of ${t.copies.length} copies pulled`}</span>` : ""}
      ${state.sortBy === "new" && t.addedAt ? `<span class="subtitle">Added ${fmtDate(t.addedAt)}</span>` : ""}
      <span class="meta">${availability(t.copies)}</span>
    </span></a></li>`;
}

function viewCatalog() {
  current = [];
  const cats = [...new Set(state.titles.map((t) => t.category).filter(Boolean))].sort();
  app.innerHTML = `
    <input id="q" type="search" placeholder="Search by title, author or ISBN"
           value="${h(state.query)}" autocomplete="off" aria-label="Search">
    <div class="row filters">
      <select id="cat" aria-label="Category">
        <option value="">All categories</option>
        ${cats.map((c) => `<option ${c === state.category ? "selected" : ""}>${h(c)}</option>`).join("")}
      </select>
      <select id="sortBy" aria-label="Sort by">
        <option value="title" ${state.sortBy === "title" ? "selected" : ""}>Sort by title</option>
        <option value="author" ${state.sortBy === "author" ? "selected" : ""}>Sort by author</option>
        <option value="new" ${state.sortBy === "new" ? "selected" : ""}>New additions</option>
      </select>
      ${state.librarian ? `<select id="review" aria-label="Review">
        <option value="">Any review</option>
        <option value="any" ${state.review === "any" ? "selected" : ""}>Flagged (Tier 1 or 2)</option>
        <option value="1" ${state.review === "1" ? "selected" : ""}>Tier 1</option>
        <option value="2" ${state.review === "2" ? "selected" : ""}>Tier 2</option>
        <option value="none" ${state.review === "none" ? "selected" : ""}>Not flagged</option>
      </select>
      <select id="dist" aria-label="Distribution">
        <option value="">Any distribution</option>
        <option value="in" ${state.dist === "in" ? "selected" : ""}>In distribution</option>
        <option value="out" ${state.dist === "out" ? "selected" : ""}>Not in distribution</option>
      </select>` : ""}
      <label class="inline"><input type="checkbox" id="avail" ${state.availableOnly ? "checked" : ""}> Available</label>
    </div>
    <p class="count" id="count"></p>
    <ul class="titles" id="list"></ul>
    <div class="actions"><button class="btn plain" id="more" hidden>Show more</button></div>`;
  const draw = () => {
    const words = fold(state.query).split(/\s+/).filter(Boolean);
    const hits = state.titles.filter((t) =>
      (!state.category || t.category === state.category) &&
      (!state.availableOnly || t.copies.some((c) => !isOut(c))) &&
      (!state.librarian || !state.review || reviewMatch(t)) &&
      (!state.librarian || !state.dist || distMatch(t)) &&
      words.every((w) => t._s.includes(w)));
    if (state.sortBy === "author") {
      hits.sort((a, b) => a.authorKey.localeCompare(b.authorKey) || a.sort.localeCompare(b.sort));
    } else if (state.sortBy === "new") {
      hits.sort((a, b) => b.addedAt.localeCompare(a.addedAt) || b.lastId - a.lastId);
    }
    const copies = hits.reduce((n, t) => n + t.copies.length, 0);
    app.querySelector("#count").textContent = `${hits.length.toLocaleString("en")} ${hits.length === 1 ? "title" : "titles"}`
      + (copies !== hits.length ? `, ${copies.toLocaleString("en")} books` : "");
    app.querySelector("#list").innerHTML = hits.slice(0, state.shown).map(titleItem).join("");
    app.querySelector("#more").hidden = hits.length <= state.shown;
  };
  draw();
  app.querySelector("#q").oninput = (e) => { state.query = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#cat").onchange = (e) => { state.category = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#sortBy").onchange = (e) => { state.sortBy = e.target.value; state.shown = PAGE; draw(); };
  const dv = app.querySelector("#dist");
  if (dv) dv.onchange = (e) => { state.dist = e.target.value; state.shown = PAGE; draw(); };
  const rv = app.querySelector("#review");
  if (rv) rv.onchange = (e) => { state.review = e.target.value; state.shown = PAGE; draw(); };
  app.querySelector("#avail").onchange = (e) => { state.availableOnly = e.target.checked; state.shown = PAGE; draw(); };
  app.querySelector("#more").onclick = () => { state.shown += PAGE * 2; draw(); };
}

function copyLine(c, i) {
  const loan = state.loans.get(c.id);
  let status;
  if (isOut(c)) status = `Checked out${loan ? ` by ${h(loan.borrower_email)}` : ""} · ${dueText(c)}`;
  else if (c.status === "in_bin" && state.librarian) status = `In the return bin${loan ? ` (from ${h(loan.borrower_email)})` : ""}`;
  else status = "On the shelf";
  const tools = state.librarian ? `
    ${c.status !== "on_shelf" ? `<button class="link" data-act="reshelve" data-id="${c.id}">Reshelve</button> · ` : ""}
    <button class="link" data-act="pull" data-id="${c.id}">${c.in_distribution === false ? "Put back in distribution" : "Take out of distribution"}</button> ·
    <a href="#/edit/${c.id}">Edit</a>` : "";
  return `<li><span>Copy ${i + 1}: ${status}${c.in_distribution === false ? " · <strong>not in distribution</strong>" : ""}</span>${tools ? `<span class="small">${tools}</span>` : ""}</li>`;
}

// A title's page: from the catalog or from a scan.
function viewTitle(t) {
  current = t.copies;
  const b = t.copies[0];
  const added = t.copies.map((c) => c.created_at).filter(Boolean).sort()[0];
  const facts = [
    ["Series", t.series], ["Published", b.publication || b.year], ["Category", b.category],
    ["Shelf", b.shelf], ["Format", b.format], ["Language", b.language],
    ["ISBN", [...new Set(t.copies.map((c) => c.isbn).filter(Boolean))].join(", ")],
    ["Date added", added ? fmtDate(added) : ""],
    ["Notes", b.notes],
  ].filter(([, v]) => v);
  app.innerHTML = `
    <div class="book-head">
      ${cover(t)}
      <div>
        <h1>${h(t.main)}</h1>
        ${t.sub ? `<p class="subtitle">${h(t.sub)}</p>` : ""}
        <p class="author">${h(t.authors || "Unknown author")}</p>
        <p class="meta">${availability(t.copies)}</p>
      </div>
    </div>
    ${controls(t.copies)}
    <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${h(v)}</dd>`).join("")}</dl>
    ${state.librarian ? `<h2>Copies</h2>
      <ul class="copies">${t.copies.map(copyLine).join("")}</ul>
      <h2>Theology review <span class="quiet small">(only you can see this)</span></h2>
      <form class="stack review" id="reviewForm">
        <label for="rvTier">Tier</label>
        <select id="rvTier">
          <option value="0" ${tierOf(t) === 0 ? "selected" : ""}>Not flagged</option>
          <option value="1" ${tierOf(t) === 1 ? "selected" : ""}>Tier 1: not recommended</option>
          <option value="2" ${tierOf(t) === 2 ? "selected" : ""}>Tier 2: read with discernment</option>
        </select>
        <label for="rvConcern">Concern</label>
        <textarea id="rvConcern" rows="3">${h(concernOf(t))}</textarea>
        <p class="quiet small">Saved automatically.</p>
      </form>` : ""}`;
  const rf = app.querySelector("#reviewForm");
  if (rf) {
    const save = async () => {
      const tier = Number(rf.querySelector("#rvTier").value);
      const concern = rf.querySelector("#rvConcern").value.trim() || null;
      const ids = t.copies.map((c) => c.id);
      await run(async () => {
        if (!tier) must(await sb.from("book_reviews").delete().in("book_id", ids));
        else must(await sb.from("book_reviews").upsert(
          ids.map((id) => ({ book_id: id, tier, concern })), { onConflict: "book_id" }).select());
        await loadReviews();
      }, "Review saved.");
    };
    rf.onsubmit = (e) => e.preventDefault();
    rf.querySelector("#rvTier").onchange = save;
    rf.querySelector("#rvConcern").onchange = save;
  }
}

function viewBook(id) {
  const b = book(id);
  if (!b) { current = []; app.innerHTML = `<p>That book isn't in the catalog.</p><p><a href="#/">Back to the catalog</a></p>`; return; }
  viewTitle(titleOf(b));
}

function viewIsbn(code) {
  const isbn = toIsbn13(decodeURIComponent(code));
  const copies = state.books.filter((b) => b.isbn === isbn).sort((a, b) => a.id - b.id);
  if (!copies.length) {
    current = [];
    app.innerHTML = `
      <h1>Not found</h1>
      <p>No book with ISBN ${h(isbn)}. Some books carry a store barcode instead;
      try searching by title.</p>
      <div class="actions">
        <button class="btn" id="again">Scan again</button>
        <a href="#/">Search</a>
        ${state.librarian ? `<a href="#/add?isbn=${encodeURIComponent(isbn)}">Add this book</a>` : ""}
      </div>`;
    app.querySelector("#again").onclick = scanAndOpen;
    return;
  }
  viewTitle({ ...titleOf(copies[0]), copies });
}

function viewMine() {
  current = [];
  if (!state.email) {
    app.innerHTML = `
      <h1>My Books</h1>
      <form class="checkout" id="login">
        <label for="email">Your email</label>
        <div class="row">
          <input id="email" name="email" type="email" autocomplete="email" required>
          <button class="btn">Show my books</button>
        </div>
      </form>`;
    app.querySelector("#login").onsubmit = async (e) => {
      e.preventDefault();
      rememberEmail(e.target.email.value);
      if (await run(loadMine)) render();
    };
    return;
  }
  const mine = state.books.filter((b) => state.mine.has(b.id) && isOut(b))
    .sort((a, b) => a.due_at.localeCompare(b.due_at));
  app.innerHTML = `
    <h1>My Books</h1>
    <p class="quiet">${h(state.email)} · <button class="link" data-act="forget">not you?</button></p>
    ${mine.length ? `<ul class="titles">${mine.map((b) => {
      const t = titleOf(b);
      return `<li><a class="entry" href="#/book/${b.id}">
        ${cover(t)}
        <span class="text">
          <span class="title">${h(t.main)}</span>
          ${t.sub ? `<span class="subtitle">${h(t.sub)}</span>` : ""}
          <span class="author">${h(t.authors || "")}</span>
          <span class="meta ${isOverdue(b) ? "late" : ""}">${isOverdue(b) ? "Overdue since" : "Due"} ${fmtDate(b.due_at)}</span>
        </span></a></li>`;
    }).join("")}</ul>
    <p class="quiet small">To return a book, scan it and put it in the return bin.</p>`
      : `<p>You have no books checked out.</p>`}`;
}

// --------------------------------------------------------------- librarian

function viewLibrarianLogin() {
  current = [];
  app.innerHTML = `
    <h1>Librarian</h1>
    <form class="checkout" id="lib">
      <label for="pass">Librarian password</label>
      <div class="row">
        <input id="pass" name="pass" type="password" autocomplete="current-password" required>
        <button class="btn">Sign in</button>
      </div>
    </form>`;
  app.querySelector("#lib").onsubmit = async (e) => {
    e.preventDefault();
    e.submitter.disabled = true;
    const { error } = await sb.auth.signInWithPassword({ email: config.librarianEmail, password: e.target.pass.value });
    e.submitter.disabled = false;
    if (error) { flash(/invalid/i.test(error.message) ? "Wrong password." : errText(error), true); return; }
    await checkLibrarian();
    if (!state.librarian) { flash("That login isn't set up as the librarian.", true); await sb.auth.signOut(); return; }
    render();
  };
}

function viewAdmin() {
  current = [];
  if (!state.librarian) return viewLibrarianLogin();
  const bin = state.books.filter((b) => b.status === "in_bin")
    .sort((a, b) => a.returned_at.localeCompare(b.returned_at));
  const out = state.books.filter(isOut).sort((a, b) => a.due_at.localeCompare(b.due_at));
  const who = (b) => h(state.loans.get(b.id)?.borrower_email || "");
  const row = (b, extra, tools = "") => `<li><span><a href="#/book/${b.id}">${h(splitTitle(b.title).main)}</a>
      <span class="quiet small"> · ${extra}</span></span>${tools}</li>`;
  app.innerHTML = `
    <h1>Librarian</h1>
    <div class="actions"><a class="btn" href="#/bulk">Add books</a>
      <a href="#/add">Add one by hand</a></div>

    <h2>Return bin (${bin.length})</h2>
    ${bin.length ? `<ul class="copies">${bin.map((b) => row(b, `${who(b)}, returned ${fmtDate(b.returned_at)}`,
        `<button class="link small" data-act="reshelve" data-id="${b.id}">Reshelve</button>`)).join("")}</ul>
      <div class="actions"><button class="btn plain" id="allBin">Reshelve all</button></div>`
      : `<p class="quiet">Empty.</p>`}

    <h2>Checked out (${out.length})</h2>
    ${out.length ? `<ul class="copies">${out.map((b) => row(b,
        `<span class="${isOverdue(b) ? "late" : ""}">${who(b)}, ${dueText(b)}</span>`)).join("")}</ul>`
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
      "cover_url", "lt_books_id", "copy_number", "withdrawn_at", "created_at"]);
  } else {
    const rows = (await fetchAll("loans", "id,book_id,books(title),borrower_email,checked_out_at,due_at,returned_at,reshelved_at"))
      .map((r) => ({ ...r, title: r.books?.title }));
    text = csv(rows, ["id", "book_id", "title", "borrower_email", "checked_out_at", "due_at", "returned_at", "reshelved_at"]);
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
        cover_url: d.cover?.medium?.replace("http://", "https://") || "",
      };
    }
  } catch { /* try the next source */ }
  try {
    const gb = `https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}`;
    let r = await fetch(gb);
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 1500)); r = await fetch(gb); }
    const v = (await r.json()).items?.[0]?.volumeInfo;
    if (v) {
      const year = /\d{4}/.exec(v.publishedDate || "")?.[0] || "";
      return {
        title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
        authors: (v.authors || []).join(", "),
        publication: v.publisher && year ? `${v.publisher} (${year})` : v.publisher || year,
        year,
        language: { en: "English", tr: "Turkish", de: "German", fr: "French" }[v.language] || "",
        cover_url: (v.imageLinks?.thumbnail || "").replace("http://", "https://").replace("&edge=curl", ""),
      };
    }
  } catch { /* nothing found */ }
  return null;
}

const LANG3 = { eng: "English", tur: "Turkish", ger: "German", fre: "French", spa: "Spanish", ita: "Italian", ara: "Arabic", rus: "Russian" };
const LANG2 = { en: "English", tr: "Turkish", de: "German", fr: "French", es: "Spanish", it: "Italian", ar: "Arabic", ru: "Russian" };
const pubLine = (pub, year) => (pub && year ? `${pub} (${year})` : pub || year || "");

// Search by title (and author, if typed) for books with no usable barcode.
async function searchTitle(title, author) {
  const ol = (async () => {
    const p = new URLSearchParams({ title, limit: "8",
      fields: "title,subtitle,author_name,first_publish_year,publisher,isbn,cover_i,language" });
    if (author) p.set("author", author);
    const r = await fetch(`https://openlibrary.org/search.json?${p}`);
    return ((await r.json()).docs || []).map((d) => ({
      title: d.subtitle ? `${d.title}: ${d.subtitle}` : d.title,
      authors: (d.author_name || []).join(", "),
      publication: pubLine(d.publisher?.[0], d.first_publish_year ? String(d.first_publish_year) : ""),
      year: d.first_publish_year ? String(d.first_publish_year) : "",
      isbn: (d.isbn || []).find((i) => /^97[89]\d{10}$/.test(i)) || "",
      cover_url: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : "",
      language: d.language?.length === 1 ? LANG3[d.language[0]] || "" : "",
    }));
  })().catch(() => []);
  const gb = (async () => {
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(`intitle:${title}`)}`
      + `${author ? `+${encodeURIComponent(`inauthor:${author}`)}` : ""}&maxResults=8`;
    let r = await fetch(url);
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 1500)); r = await fetch(url); }
    return ((await r.json()).items || []).map(({ volumeInfo: v }) => {
      const ids = v.industryIdentifiers || [];
      const id13 = ids.find((i) => i.type === "ISBN_13")?.identifier;
      const id10 = ids.find((i) => i.type === "ISBN_10")?.identifier;
      const year = /\d{4}/.exec(v.publishedDate || "")?.[0] || "";
      return {
        title: v.subtitle ? `${v.title}: ${v.subtitle}` : v.title,
        authors: (v.authors || []).join(", "),
        publication: pubLine(v.publisher, year),
        year,
        isbn: id13 || (id10 ? toIsbn13(id10) : ""),
        cover_url: (v.imageLinks?.thumbnail || "").replace("http://", "https://").replace("&edge=curl", ""),
        language: LANG2[v.language] || "",
      };
    });
  })().catch(() => []);
  const seen = new Set();
  const out = [];
  for (const d of [...await ol, ...await gb]) {
    if (!d.title) continue;
    const k = fold(d.title) + "|" + fold(String(d.authors).split(",")[0]);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(d);
  }
  return out.slice(0, 10);
}

const FIELDS = [
  ["title", "Title", true], ["authors", "Authors"], ["author_sort", "Sort author as (Last, First)"],
  ["isbn", "ISBN"], ["publication", "Publisher"], ["year", "Year"], ["category", "Category"],
  ["ddc", "Dewey number"], ["shelf", "Shelf"], ["series", "Series"], ["language", "Language"],
  ["format", "Format"], ["cover_url", "Cover image URL"], ["notes", "Notes"],
];

function viewForm(id, params) {
  current = [];
  if (!state.librarian) return viewLibrarianLogin();
  const editing = id ? book(id) : null;
  if (id && !editing) { app.innerHTML = `<p>Book not found.</p>`; return; }
  const b = editing || { isbn: params.get("isbn") || "", language: guessLanguage(params.get("isbn")) || "English" };
  const siblings = editing ? (titleOf(editing)?.copies || [editing]) : [];
  const cats = [...new Set(state.books.map((x) => x.category).filter(Boolean))].sort();
  const fieldsHtml = FIELDS.map(([k, label, req]) =>
    k === "author_sort" ? ""
    : k === "title" ? `
        <label>${label}<span class="row" style="margin-top:.25rem">
          <input name="title" value="${h(b.title)}" required style="margin:0">
          <button type="button" class="btn plain" id="findTitle">Find by title</button></span></label>
        <div id="hits" aria-live="polite"></div>`
    : k === "isbn" ? `
        <label>${label}<span class="row" style="margin-top:.25rem">
          <input name="isbn" inputmode="numeric" value="${h(b.isbn)}" style="margin:0">
          <button type="button" class="btn plain" id="lookup">Look up</button></span></label>`
    : k === "notes" ? `<label>${label}<textarea name="notes" rows="2">${h(b.notes)}</textarea></label>`
    : `<label>${label}<input name="${k}" value="${h(b[k])}" ${req ? "required" : ""}
        ${k === "category" ? 'list="cats"' : ""} ${k === "year" ? 'inputmode="numeric"' : ""}></label>`).join("");
  app.innerHTML = `
    <h1>${editing ? "Edit book" : "Add a book"}</h1>
    ${editing ? "" : `<div class="actions"><button type="button" class="btn" id="scanIsbn">Scan barcode</button>
      <span class="quiet small">fills in the details</span></div>`}
    <form id="bookForm" class="stack">
      <div class="actions top">
        <button class="btn">${editing ? "Save" : "Add"}</button>
        <a href="${editing ? `#/book/${editing.id}` : "#/admin"}">Cancel</a>
      </div>
      ${fieldsHtml}
      <datalist id="cats">${cats.map((c) => `<option>${h(c)}</option>`).join("")}</datalist>
      <label>Copies<input name="copies" type="number" min="1" max="50" value="${editing ? siblings.length : 1}"></label>
      <details class="filing">
        <summary>Author filing name</summary>
        <label>Filed under (Last, First)<input name="author_sort" value="${h(b.author_sort)}"></label>
        <p class="quiet small">Filled in automatically from Authors. Change it only if the author files in the wrong place.</p>
      </details>
      ${editing ? `<div class="actions"><button type="button" class="link" id="remove">${siblings.length > 1 ? "Remove this copy from catalog" : "Remove from catalog"}</button></div>` : ""}
    </form>`;

  const form = app.querySelector("#bookForm");
  let sortTouched = false;
  form.elements.author_sort.addEventListener("input", () => { sortTouched = true; });
  const syncSort = () => {
    if (sortTouched) return;
    const a = form.elements.authors.value.trim();
    form.elements.author_sort.value = a ? authorSort(a) : "";
  };
  form.elements.authors.addEventListener("input", syncSort);

  const fill = (d, force = false) => {
    for (const [k, v] of Object.entries(d)) {
      if (v && form.elements[k] && (force || !form.elements[k].value)) form.elements[k].value = v;
    }
    if (d.language && form.elements.language.value === "English") form.elements.language.value = d.language;
    if (d.ddc && !form.elements.category.value) form.elements.category.value = categoryFor(d.ddc);
    if (force || !form.elements.author_sort.value) syncSort();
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
    else flash("No details found online. Try \"Find by title\", or type them in.", true);
  };
  app.querySelector("#lookup").onclick = doLookup;
  app.querySelector("#scanIsbn")?.addEventListener("click", async () => {
    const code = await scanBarcode();
    if (!code) return;
    form.elements.isbn.value = code;
    if (!form.elements.title.value) doLookup();
  });
  if (!editing && b.isbn) doLookup();

  // Backup when there's no barcode or it isn't found: search by title.
  const hitsEl = app.querySelector("#hits");
  let hits = [];
  app.querySelector("#findTitle").onclick = async () => {
    const t = form.elements.title.value.trim();
    if (!t) { flash("Type a title, or part of one, first.", true); return; }
    hitsEl.innerHTML = `<p class="quiet small">Searching…</p>`;
    hits = await searchTitle(t, form.elements.authors.value.trim());
    hitsEl.innerHTML = hits.length
      ? `<p class="quiet small">Pick the right one. Check the ISBN matches your copy.</p>
         <ul class="plain hits">${hits.map((d, i) => `<li><span>${h(d.title)}<br>
           <span class="quiet small">${h([d.authors, d.publication, d.isbn].filter(Boolean).join(" · "))}</span></span>
           <button type="button" class="link small" data-pick="${i}">Use this</button></li>`).join("")}</ul>`
      : `<p class="quiet small">Nothing found. Please type the details in.</p>`;
  };
  hitsEl.onclick = (e) => {
    const btn = e.target.closest("[data-pick]");
    if (!btn) return;
    fill(hits[Number(btn.dataset.pick)], true);
    hitsEl.innerHTML = "";
    flash("Filled in. Check the details, then add.");
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const row = {};
    for (const [k] of FIELDS) { const v = form.elements[k].value.trim(); row[k] = v === "" ? null : v; }
    row.isbn = row.isbn ? toIsbn13(row.isbn) : null;
    row.year = row.year && /^\d{1,4}$/.test(row.year) ? Number(row.year) : null;
    row.title_sort = titleSort(row.title);
    row.author_sort = row.author_sort || (row.authors ? authorSort(row.authors) : null);
    const want = Math.min(Math.max(Number(form.elements.copies.value) || 1, 1), 50);
    const submitter = e.submitter;
    submitter.disabled = true;
    if (editing) {
      const have = siblings.length;
      let toRemove = [];
      if (want < have) {
        const k = have - want;
        const removable = siblings.filter((c) => c.status === "on_shelf")
          .sort((a, c) => (a.id === editing.id) - (c.id === editing.id) || c.copy_number - a.copy_number || c.id - a.id);
        if (removable.length < k) {
          flash(`Only ${removable.length} of the copies can be removed now. The rest are checked out or in the return bin: reshelve them first.`, true);
          submitter.disabled = false;
          return;
        }
        if (!confirm(`Remove ${k} ${k === 1 ? "copy" : "copies"} of "${row.title}" from the catalog?`)) {
          submitter.disabled = false;
          return;
        }
        toRemove = removable.slice(0, k);
      }
      const removed = new Set(toRemove.map((c) => c.id));
      let addedIds = [];
      const ok = await run(async () => {
        must(await sb.from("books").update(row).eq("id", editing.id));
        // The other copies share the title's details (not shelf or notes).
        const others = siblings.filter((c) => c.id !== editing.id).map((c) => c.id);
        if (others.length) {
          const shared = Object.fromEntries(Object.entries(row).filter(([k]) => k !== "shelf" && k !== "notes"));
          must(await sb.from("books").update(shared).in("id", others));
        }
        for (const c of toRemove) {
          const { error } = await sb.from("books").delete().eq("id", c.id);
          if (error?.code === "23503") {
            // Has loan history: keep the record, hide it.
            must(await sb.from("books").update({ withdrawn_at: new Date().toISOString() }).eq("id", c.id));
          } else if (error) throw error;
        }
        if (want > have) {
          const top = Math.max(0, ...siblings.map((c) => c.copy_number || 0));
          const rows = Array.from({ length: want - have }, (_, i) => ({ ...row, notes: null, copy_number: top + i + 1 }));
          addedIds = must(await sb.from("books").insert(rows).select("id")).map((r) => r.id);
        }
        for (const id2 of [editing.id, ...siblings.map((c) => c.id), ...addedIds]) await refreshBook(id2);
      }, want === have ? "Saved." : want > have ? `Saved. Added ${want - have} ${want - have === 1 ? "copy" : "copies"}.`
        : `Saved. Removed ${have - want} ${have - want === 1 ? "copy" : "copies"}.`);
      if (ok) {
        const left = siblings.filter((c) => !removed.has(c.id));
        location.hash = `#/book/${(left.find((c) => c.id === editing.id) || left[0]).id}`;
      }
    } else {
      const top = Math.max(0, ...state.books.filter((x) => row.isbn && x.isbn === row.isbn).map((x) => x.copy_number || 0));
      const rows = Array.from({ length: want }, (_, i) => ({ ...row, copy_number: top + i + 1 }));
      let added;
      if (await run(async () => {
        added = must(await sb.from("books").insert(rows).select("id"));
        for (const r of added) await refreshBook(r.id);
      }, want === 1 ? "Added." : `Added ${want} copies.`)) location.hash = `#/book/${added[0].id}`;
    }
    submitter.disabled = false;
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

// ------------------------------------------------------- scan several books

// ISBN groups used by Turkish publishers: 975, 9944, 605, 625.
const guessLanguage = (isbn) => /^978(975|9944|605|625)/.test(String(isbn || "")) ? "Turkish" : "";

// ISBNs the scanner couldn't find online, kept on this device until they're added by hand.
const ASIDE_KEY = "uci-library.aside";
const getAside = () => { try { return JSON.parse(localStorage.getItem(ASIDE_KEY)) || []; } catch { return []; } };
const saveAside = (list) => { try { localStorage.setItem(ASIDE_KEY, JSON.stringify([...new Set(list)])); } catch { /* private mode */ } };

// Look-ups go one at a time so a fast run of scans doesn't trip the free services' limits.
let lookupChain = Promise.resolve();
const lookupQueued = (isbn) => {
  const p = lookupChain.then(() => lookupIsbn(isbn));
  lookupChain = p.catch(() => {});
  return p;
};

const COPY_FIELDS = ["title", "title_sort", "authors", "author_sort", "isbn", "publication", "year",
  "ddc", "category", "language", "series", "format", "cover_url"];
const bulkAdded = [];       // books added in this visit, newest first
const inflight = new Set();

async function bulkHandle(code) {
  const isbn = toIsbn13(code);
  if (!/^97[89]\d{10}$/.test(isbn)) return { kind: "bad", text: `${code}: not a book (ISBN) barcode` };
  if (inflight.has(isbn)) return { kind: "dupe", text: `${isbn}: already being added` };

  const have = state.books.filter((b) => b.isbn === isbn);
  if (have.length) {
    const src = have[0];
    const name = splitTitle(src.title).main;
    return {
      kind: "dupe",
      text: `Already in the catalog: ${name} (${have.length} ${have.length === 1 ? "copy" : "copies"}).`,
      action: {
        label: "Add another copy",
        run: async () => {
          const n = state.books.filter((b) => b.isbn === isbn).length;
          const row = Object.fromEntries(COPY_FIELDS.map((k) => [k, src[k] ?? null]));
          const [added] = must(await sb.from("books").insert([{ ...row, copy_number: n + 1 }]).select("id"));
          await refreshBook(added.id);
          bulkAdded.unshift({ id: added.id, title: src.title });
          return `Added copy ${n + 1} of ${name}.`;
        },
      },
    };
  }

  inflight.add(isbn);
  try {
    let found;
    try { found = await lookupQueued(isbn); } catch { found = null; }
    if (!found?.title) {
      saveAside([...getAside(), isbn]);
      return { kind: "aside", text: `${isbn}: not found online, set aside` };
    }
    const row = {
      title: found.title,
      title_sort: titleSort(found.title),
      authors: found.authors || null,
      author_sort: found.authors ? authorSort(found.authors) : null,
      isbn,
      publication: found.publication || null,
      year: found.year ? Number(found.year) : null,
      ddc: found.ddc || null,
      category: found.ddc ? categoryFor(found.ddc) || null : null,
      language: found.language || guessLanguage(isbn) || "English",
      cover_url: found.cover_url || null,
      copy_number: 1,
    };
    try {
      const [added] = must(await sb.from("books").insert([row]).select("id"));
      await refreshBook(added.id);
      bulkAdded.unshift({ id: added.id, title: row.title });
    } catch (e) {
      saveAside([...getAside(), isbn]);
      return { kind: "aside", text: `${isbn}: couldn't save (${errText(e)}), set aside` };
    }
    saveAside(getAside().filter((x) => x !== isbn));
    return { kind: "ok", text: `Added: ${splitTitle(row.title).main}` };
  } finally {
    inflight.delete(isbn);
  }
}

function viewBulk() {
  current = [];
  if (!state.librarian) return viewLibrarianLogin();
  // Anything added since (by hand, say) no longer needs setting aside.
  const aside = getAside().filter((i) => !state.books.some((b) => b.isbn === i));
  saveAside(aside);
  app.innerHTML = `
    <h1>Add books</h1>
    <p class="quiet">Hold each book's barcode to the camera, one after another. Books found online are
      added straight away. Any that can't be found are set aside here, so you can keep going and add them by hand later.</p>
    <div class="actions"><button type="button" class="btn" id="bulkScan">Start scanning</button>
      <a href="#/add">Add one by hand</a> <a href="#/admin">Back</a></div>
    ${bulkAdded.length ? `<h2>Added so far (${bulkAdded.length})</h2>
      <ul class="plain">${bulkAdded.map((b) => `<li><span>${h(splitTitle(b.title).main)}</span>
        <a href="#/edit/${b.id}">Edit</a></li>`).join("")}</ul>` : ""}
    <h2>Set aside (${aside.length})</h2>
    ${aside.length ? `<ul class="plain">${aside.map((i) => `<li><span>${h(i)}</span>
        <span><a href="#/add?isbn=${encodeURIComponent(i)}">Add by hand</a> ·
        <button type="button" class="link small" data-forget="${h(i)}">Forget</button></span></li>`).join("")}</ul>
      <p class="quiet small">Saved on this device only.</p>`
      : `<p class="quiet">Nothing set aside.</p>`}`;
  app.querySelector("#bulkScan").onclick = async () => {
    await scanMany({ onCode: bulkHandle });
    render();
  };
  app.querySelectorAll("[data-forget]").forEach((b) => {
    b.onclick = () => { saveAside(getAside().filter((x) => x !== b.dataset.forget)); render(); };
  });
}

// ----------------------------------------------------------------- router

function chrome(route) {
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.getAttribute("href").slice(2) === route));
  const ver = ` · <span class="quiet">Version ${VERSION}</span>`;
  document.getElementById("footer").innerHTML = state.librarian
    ? `<a href="#/admin">Librarian</a> · <button class="link" id="libOut">Sign out</button>${ver}`
    : `<a href="#/admin">Librarian</a>${ver}`;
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
    case "bulk": return viewBulk();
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
  await loadReviews();
}

sb.auth.onAuthStateChange((event, session) => {
  state.session = session;
  if (event === "SIGNED_OUT") {
    state.librarian = false;
    state.loans = new Map();
    state.reviews = new Map();
    state.review = "";
    state.dist = "";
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
