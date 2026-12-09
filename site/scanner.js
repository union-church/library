// Phone camera barcode scanner.
//
// Uses the browser's built-in BarcodeDetector where it exists (Chrome on
// Android). Elsewhere, notably iPhone Safari, it loads a WebAssembly
// barcode reader with the same interface, on first use only.

const PONYFILL = "https://cdn.jsdelivr.net/npm/barcode-detector@3.2.5/ponyfill/+esm";
const FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"];

let detectorPromise = null;

function getDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      if ("BarcodeDetector" in window) {
        try {
          const supported = await window.BarcodeDetector.getSupportedFormats();
          if (supported.includes("ean_13")) {
            return new window.BarcodeDetector({
              formats: FORMATS.filter((f) => supported.includes(f)),
            });
          }
        } catch { /* fall through to the WebAssembly reader */ }
      }
      const { BarcodeDetector, prepareZXingModule, ZXING_WASM_VERSION } = await import(PONYFILL);
      // Load the reader's WebAssembly from the same CDN host as the rest.
      prepareZXingModule({
        overrides: {
          locateFile: (file, prefix) => file.endsWith(".wasm")
            ? `https://cdn.jsdelivr.net/npm/zxing-wasm@${ZXING_WASM_VERSION}/dist/reader/${file}`
            : prefix + file,
        },
      });
      return new BarcodeDetector({ formats: FORMATS });
    })();
    detectorPromise.catch(() => { detectorPromise = null; });
  }
  return detectorPromise;
}

// Opens a full-screen camera view. Resolves with the scanned (or typed)
// code, or null if the person cancels.
export function scanBarcode({ prompt = "Point the camera at the barcode." } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "scanner";
    overlay.innerHTML = `
      <div class="scanner-view">
        <video playsinline muted autoplay></video>
        <div class="scanner-frame" aria-hidden="true"></div>
      </div>
      <div class="scanner-panel">
        <p class="scanner-msg">${prompt}</p>
        <form class="scanner-manual">
          <input name="code" inputmode="numeric" autocomplete="off"
                 placeholder="Or type the ISBN" aria-label="ISBN">
          <button class="btn">Go</button>
        </form>
        <button type="button" class="btn plain scanner-cancel">Cancel</button>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("no-scroll");

    const video = overlay.querySelector("video");
    const msg = overlay.querySelector(".scanner-msg");
    let stream = null;
    let done = false;
    let timer = null;

    function finish(code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      overlay.remove();
      document.body.classList.remove("no-scroll");
      window.removeEventListener("hashchange", onHash);
      resolve(code);
    }
    const onHash = () => finish(null);
    window.addEventListener("hashchange", onHash);

    overlay.querySelector(".scanner-cancel").onclick = () => finish(null);
    overlay.querySelector(".scanner-manual").onsubmit = (e) => {
      e.preventDefault();
      const v = e.target.code.value.trim();
      if (v) finish(v);
    };

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        msg.textContent = "This browser can't use the camera here. Type the ISBN instead.";
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
          audio: false,
        });
      } catch (err) {
        msg.textContent = err.name === "NotAllowedError"
          ? "Camera access was blocked. Allow it in your browser settings, or type the ISBN."
          : "Couldn't start the camera. Type the ISBN instead.";
        return;
      }
      if (done) { stream.getTracks().forEach((t) => t.stop()); return; }
      video.srcObject = stream;
      try { await video.play(); } catch { /* autoplay attribute covers it */ }

      let detector;
      try {
        detector = await getDetector();
      } catch {
        msg.textContent = "Couldn't load the barcode reader. Check your connection, or type the ISBN.";
        return;
      }

      const tick = async () => {
        if (done) return;
        try {
          if (video.readyState >= 2) {
            const codes = await detector.detect(video);
            // Prefer an ISBN if the camera sees several barcodes.
            const hit = codes.find((c) => /^97[89]\d{10}$/.test(c.rawValue)) || codes[0];
            if (hit && !done) {
              navigator.vibrate?.(60);
              finish(hit.rawValue);
              return;
            }
          }
        } catch { /* a bad frame; keep trying */ }
        timer = setTimeout(tick, 150);
      };
      tick();
    })();
  });
}

// Keeps the camera open and reports every barcode it sees, one after
// another, for adding a pile of books. onCode(code) may be async and returns
// { kind: "ok" | "aside" | "dupe" | "bad", text, action? }; lookups run in the
// background so scanning never waits. Resolves when the person taps Done.
export function scanMany({ onCode, prompt = "Scan one book after another. Any it can't find are set aside for later." }) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "scanner";
    overlay.innerHTML = `
      <div class="scanner-view">
        <video playsinline muted autoplay></video>
        <div class="scanner-frame" aria-hidden="true"></div>
        <div class="scanner-tally" aria-live="polite">0 added · 0 set aside</div>
      </div>
      <div class="scanner-panel">
        <p class="scanner-msg">${prompt}</p>
        <ul class="scanner-log"></ul>
        <form class="scanner-manual">
          <input name="code" inputmode="numeric" autocomplete="off"
                 placeholder="Or type an ISBN" aria-label="ISBN">
          <button class="btn plain">Add</button>
        </form>
        <button type="button" class="btn scanner-done">Done</button>
      </div>`;
    document.body.appendChild(overlay);
    document.body.classList.add("no-scroll");

    const video = overlay.querySelector("video");
    const msg = overlay.querySelector(".scanner-msg");
    const log = overlay.querySelector(".scanner-log");
    const tallyEl = overlay.querySelector(".scanner-tally");
    const counts = { ok: 0, aside: 0 };
    const jobs = [];
    let stream = null;
    let done = false;
    let timer = null;
    let last = { code: "", at: 0 };

    const tally = () => { tallyEl.textContent = `${counts.ok} added · ${counts.aside} set aside`; };

    function handle(code) {
      const li = document.createElement("li");
      li.className = "pending";
      li.textContent = `${code} …`;
      log.prepend(li);
      jobs.push(Promise.resolve().then(() => onCode(code)).then((r) => {
        li.className = r.kind;
        li.textContent = r.text;
        if (r.kind === "ok" || r.kind === "aside") { counts[r.kind]++; tally(); }
        if (r.action) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "link small";
          b.textContent = r.action.label;
          b.onclick = async () => {
            b.disabled = true;
            try {
              li.textContent = await r.action.run();
              li.className = "ok";
              counts.ok++; tally();
            } catch (e) { li.className = "bad"; li.textContent = e?.message || "That didn't work."; }
          };
          li.append(" ", b);
        }
      }).catch((e) => {
        li.className = "bad";
        li.textContent = `${code}: ${e?.message || "something went wrong"}`;
      }));
    }

    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      overlay.remove();
      document.body.classList.remove("no-scroll");
      window.removeEventListener("hashchange", onHash);
      resolve();
    }
    const onHash = () => finish();
    window.addEventListener("hashchange", onHash);

    const doneBtn = overlay.querySelector(".scanner-done");
    doneBtn.onclick = async () => {
      doneBtn.disabled = true;
      doneBtn.textContent = "Finishing…";
      clearTimeout(timer);
      await Promise.allSettled(jobs);
      finish();
    };
    overlay.querySelector(".scanner-manual").onsubmit = (e) => {
      e.preventDefault();
      const v = e.target.code.value.trim();
      if (!v) return;
      e.target.code.value = "";
      handle(v);
    };

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        msg.textContent = "This browser can't use the camera here. Type each ISBN instead.";
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
          audio: false,
        });
      } catch (err) {
        msg.textContent = err.name === "NotAllowedError"
          ? "Camera access was blocked. Allow it in your browser settings, or type each ISBN."
          : "Couldn't start the camera. Type each ISBN instead.";
        return;
      }
      if (done) { stream.getTracks().forEach((t) => t.stop()); return; }
      video.srcObject = stream;
      try { await video.play(); } catch { /* autoplay attribute covers it */ }

      let detector;
      try {
        detector = await getDetector();
      } catch {
        msg.textContent = "Couldn't load the barcode reader. Check your connection, or type each ISBN.";
        return;
      }

      const tick = async () => {
        if (done) return;
        let wait = 150;
        try {
          if (video.readyState >= 2) {
            const codes = await detector.detect(video);
            const hit = codes.find((c) => /^97[89]\d{10}$/.test(c.rawValue));
            if (hit && !done) {
              const now = Date.now();
              // The same book still in view isn't a new scan.
              if (hit.rawValue !== last.code || now - last.at > 5000) {
                navigator.vibrate?.(60);
                handle(hit.rawValue);
                wait = 1200; // time to swap to the next book
              }
              last = { code: hit.rawValue, at: now };
            }
          }
        } catch { /* a bad frame; keep trying */ }
        timer = setTimeout(tick, wait);
      };
      tick();
    })();
  });
}
