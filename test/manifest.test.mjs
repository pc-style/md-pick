import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));

test("uses least-privilege, on-demand page access", () => {
  assert.deepEqual(manifest.permissions.sort(), ["activeTab", "scripting", "storage"]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.equal(manifest.content_scripts, undefined);
});

test("declared extension entry points exist", async () => {
  const paths = [
    manifest.background.service_worker,
    manifest.options_ui.page,
  ];
  await Promise.all(paths.map((path) => readFile(path)));
});

test("extension code does not initiate network requests", async () => {
  const paths = ["background.js", "content.js", "options/options.js", "options/options.css"];
  for (const path of paths) {
    const source = await readFile(path, "utf8");
    assert.doesNotMatch(source, /\b(fetch|XMLHttpRequest|WebSocket)\s*\(|@import\s+url\(/, path);
  }
});
