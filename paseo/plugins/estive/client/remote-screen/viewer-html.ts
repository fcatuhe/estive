import { NOVNC_RFB_SCRIPT } from "./novnc-rfb.generated.ts";

export function buildRemoteScreenViewerHtml(background: string): string {
  const safeBg = /^#[0-9a-fA-F]{3,8}$|^rgba?\([0-9.,\s%]+\)$/.test(background) ? background : "#0d1117";
  const safeScript = NOVNC_RFB_SCRIPT.replace(/<\/script/gi, "<\\/script");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    "<style>",
    `html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${safeBg}; }`,
    `#screen { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; overflow: hidden; background: ${safeBg}; }`,
    "#screen > div { width: 100% !important; height: 100% !important; }",
    "#screen canvas { outline: none; touch-action: none; }",
    "#paste-trap { position: fixed; left: -9999px; top: 0; width: 1px; height: 1px; opacity: 0; pointer-events: none; }",
    "</style>",
    "</head>",
    "<body>",
    '<div id="screen" tabindex="0"></div>',
    '<textarea id="paste-trap" aria-hidden="true" tabindex="-1"></textarea>',
    '<script type="module">',
    safeScript,
    `
const RFB = globalThis.__ESTIVE_NOVNC_RFB__;
const screenEl = document.getElementById("screen");
const pasteTrap = document.getElementById("paste-trap");
const BG = ${JSON.stringify(safeBg)};
const XK_CONTROL_L = 0xffe3;
const XK_V = 0x0076;
const REMOTE_MODIFIER_KEYSYMS = [
  0xffe1, // Shift_L
  0xffe2, // Shift_R
  0xffe3, // Control_L
  0xffe4, // Control_R
  0xffe7, // Meta_L
  0xffe8, // Meta_R
  0xffe9, // Alt_L
  0xffea, // Alt_R
  0xffeb, // Super_L
  0xffec, // Super_R
];

function postParent(msg) {
  window.parent.postMessage(msg, "*");
}

function bytesToBase64(bytes) {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

class RelayChannel {
  constructor() {
    this.binaryType = "arraybuffer";
    this.protocol = "";
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }

  send(data) {
    if (this.readyState !== 1) return;
    let bytes;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      return;
    }
    if (bytes.byteLength === 0) return;
    postParent({ type: "vnc.tx", b64: bytesToBase64(bytes) });
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (typeof this.onclose === "function") {
      this.onclose({ code, reason, wasClean: code === 1000 });
    }
  }

  markOpen() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    if (typeof this.onopen === "function") {
      this.onopen({});
    }
  }

  deliver(arrayBuffer) {
    if (this.readyState !== 1) return;
    if (typeof this.onmessage === "function") {
      this.onmessage({ data: arrayBuffer });
    }
  }
}

let rfb = null;
let channel = null;

function teardown() {
  if (rfb) {
    try {
      rfb.disconnect();
    } catch {}
    rfb = null;
  }
  if (channel) {
    channel.close(1000, "reset");
    channel = null;
  }
  screenEl.innerHTML = "";
}

function openSession(opts) {
  teardown();
  if (typeof RFB !== "function") {
    postParent({ type: "rfb.error", message: "noVNC RFB failed to load." });
    return;
  }
  channel = new RelayChannel();
  rfb = new RFB(screenEl, channel, { wsProtocols: [] });
  rfb.scaleViewport = opts.scale !== false;
  rfb.clipViewport = opts.scale === false;
  rfb.dragViewport = false;
  rfb.viewOnly = Boolean(opts.viewOnly);
  rfb.focusOnClick = true;
  rfb.background = BG;

  rfb.addEventListener("connect", () => {
    postParent({ type: "rfb.connect" });
    try {
      rfb.focus();
    } catch {}
  });
  rfb.addEventListener("disconnect", (event) => {
    postParent({ type: "rfb.disconnect", clean: Boolean(event.detail && event.detail.clean) });
  });
  rfb.addEventListener("desktopname", (event) => {
    postParent({ type: "rfb.title", name: (event.detail && event.detail.name) || "" });
  });
  rfb.addEventListener("clipboard", (event) => {
    if (event.detail && typeof event.detail.text === "string") {
      postParent({ type: "rfb.clipboard", text: event.detail.text });
    }
  });

  channel.markOpen();
}

function charToKeysym(cp) {
  if (cp === 0x0a) return 0xff0d;
  if (cp === 0x09) return 0xff09;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  if (cp >= 0x100) return 0x01000000 | cp;
  return 0;
}

function releaseRemoteModifiers() {
  if (!rfb || rfb.viewOnly) return;
  for (const sym of REMOTE_MODIFIER_KEYSYMS) {
    rfb.sendKey(sym, null, false);
  }
}

function sendRemoteCtrlV() {
  if (!rfb || rfb.viewOnly) return;
  releaseRemoteModifiers();
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
  rfb.sendKey(XK_V, "KeyV", true);
  rfb.sendKey(XK_V, "KeyV", false);
  rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
}

function typeTextIntoRemote(text) {
  if (!rfb || rfb.viewOnly || typeof text !== "string" || text.length === 0) return;
  releaseRemoteModifiers();
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp === 0x0d) continue;
    const keysym = charToKeysym(cp);
    if (!keysym) continue;
    rfb.sendKey(keysym, null, true);
    rfb.sendKey(keysym, null, false);
  }
}

function pasteIntoRemote(text, triggerShortcut) {
  if (!rfb || rfb.viewOnly) return;
  if (typeof text === "string" && text.length > 0) {
    rfb.clipboardPasteFrom(text);
    if (triggerShortcut) {
      typeTextIntoRemote(text);
      try {
        rfb.focus();
      } catch {}
    }
    return;
  }
  if (triggerShortcut) {
    try {
      rfb.focus();
    } catch {}
    setTimeout(() => sendRemoteCtrlV(), 60);
  }
}

let pendingPasteFallback = null;

window.addEventListener(
  "keydown",
  (event) => {
    if (!rfb || rfb.viewOnly) return;
    const isPasteKey =
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === "v" || event.key === "V" || event.code === "KeyV");
    if (!isPasteKey) return;
    event.stopImmediatePropagation();
    pasteTrap.value = "";
    pasteTrap.focus({ preventScroll: true });
    if (pendingPasteFallback) clearTimeout(pendingPasteFallback);
    pendingPasteFallback = setTimeout(() => {
      pendingPasteFallback = null;
      pasteIntoRemote("", true);
    }, 100);
  },
  true,
);

pasteTrap.addEventListener("paste", (event) => {
  event.preventDefault();
  if (pendingPasteFallback) {
    clearTimeout(pendingPasteFallback);
    pendingPasteFallback = null;
  }
  const text = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
  pasteTrap.value = "";
  pasteIntoRemote(text, true);
});

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "vnc.open") {
    openSession(msg);
  } else if (msg.type === "vnc.rx" && typeof msg.b64 === "string" && channel) {
    channel.deliver(base64ToArrayBuffer(msg.b64));
  } else if (msg.type === "vnc.close") {
    teardown();
  } else if (msg.type === "vnc.viewOnly" && rfb) {
    rfb.viewOnly = Boolean(msg.value);
  } else if (msg.type === "vnc.scale" && rfb) {
    rfb.scaleViewport = Boolean(msg.value);
    rfb.clipViewport = !msg.value;
  } else if (msg.type === "vnc.ctrlAltDel" && rfb) {
    rfb.sendCtrlAltDel();
  } else if (msg.type === "vnc.paste" && typeof msg.text === "string" && rfb) {
    pasteIntoRemote(msg.text, Boolean(msg.triggerShortcut));
  }
});

screenEl.addEventListener("pointerdown", () => {
  if (rfb) {
    try {
      rfb.focus();
    } catch {}
  }
});

postParent({ type: "viewer.ready" });
`,
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}
