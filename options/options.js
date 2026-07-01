// Options page — reads/writes chrome.storage.sync. Auto-saves on change.

const FIELDS = {
  doubleTapEnabled: { type: "checkbox" },
  doubleTapKey: { type: "select" },
  doubleTapWindowMs: { type: "number" },
  includeImages: { type: "checkbox" },
  includeLinks: { type: "checkbox" },
  addFrontMatter: { type: "checkbox" },
  copyAsHtmlToo: { type: "checkbox" },
  wrapWidth: { type: "number" },
  multiSelectSeparator: { type: "text" },
  toastDurationMs: { type: "number" },
};

const DEFAULTS = {
  doubleTapEnabled: true,
  doubleTapKey: "Alt",
  doubleTapWindowMs: 320,
  includeImages: true,
  includeLinks: true,
  addFrontMatter: false,
  copyAsHtmlToo: false,
  wrapWidth: 0,
  multiSelectSeparator: "\n\n---\n\n",
  toastDurationMs: 1600,
};

const statusEl = document.getElementById("status");

function flashSaved() {
  statusEl.textContent = "Saved automatically.";
  statusEl.classList.remove("saving");
}
function flashSaving() {
  statusEl.textContent = "Saving…";
  statusEl.classList.add("saving");
}

function readValue(input, type) {
  if (type === "checkbox") return input.checked;
  if (type === "number") {
    const n = Number(input.value);
    return Number.isFinite(n) ? n : 0;
  }
  if (type === "text") return unescapeInput(input.value);
  return input.value;
}
function writeValue(input, type, v) {
  if (type === "checkbox") input.checked = Boolean(v);
  else if (type === "number") input.value = String(v ?? 0);
  else if (type === "text") input.value = escapeForInput(v ?? "");
  else input.value = v ?? "";
}

// Users see `\n\n---\n\n` literal in the separator input. Convert accordingly.
function escapeForInput(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}
function unescapeInput(s) {
  return String(s).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\");
}

async function load() {
  const current = await chrome.storage.sync.get(Object.keys(DEFAULTS));
  const merged = { ...DEFAULTS, ...current };
  for (const [key, meta] of Object.entries(FIELDS)) {
    const input = document.getElementById(key);
    if (!input) continue;
    writeValue(input, meta.type, merged[key]);
    const evt = meta.type === "checkbox" ? "change" : "input";
    input.addEventListener(evt, async () => {
      flashSaving();
      const patch = { [key]: readValue(input, meta.type) };
      await chrome.storage.sync.set(patch);
      setTimeout(flashSaved, 220);
    });
  }
  flashSaved();
}

load();
