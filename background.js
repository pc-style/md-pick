// Background service worker (MV3). Keep stateless; use chrome.storage for persistence.

const DEFAULT_SETTINGS = {
  doubleTapEnabled: true,
  doubleTapKey: "Alt", // "Alt" | "Shift" | "Control" | "Meta"
  doubleTapWindowMs: 320,
  includeImages: true,
  includeLinks: true,
  wrapWidth: 0, // 0 = no wrap
  addFrontMatter: false,
  copyAsHtmlToo: false,
  multiSelectSeparator: "\n\n---\n\n",
  toastDurationMs: 1600,
  accent: "#111111",
};

async function ensureDefaults() {
  const existing = await chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS));
  const patch = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (existing[k] === undefined) patch[k] = v;
  }
  if (Object.keys(patch).length) await chrome.storage.sync.set(patch);
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaults();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureDefaults();
});

async function togglePickerInActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  // Content script is auto-injected; but on tabs that existed before install
  // it may not be present. Try messaging first, then fall back to executeScript.
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "MDPICK_TOGGLE" });
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });
      await chrome.tabs.sendMessage(tab.id, { type: "MDPICK_TOGGLE" });
    } catch (err) {
      console.warn("md-pick: cannot activate on this tab", err);
    }
  }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle-picker") await togglePickerInActiveTab();
});

chrome.action.onClicked.addListener(async () => {
  await togglePickerInActiveTab();
});
