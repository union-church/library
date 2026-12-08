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
