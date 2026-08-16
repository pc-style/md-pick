# md-pick

Pick page elements and copy them as clean Markdown. md-pick supports multi-selection, headings, lists, tables, code blocks, blockquotes, links, and images.

## Status

Early development (`0.1.0`). Load the repository as an unpacked Chrome/Chromium Manifest V3 extension.

## Install and use

1. Open the browser's extensions page, enable developer mode, and choose **Load unpacked**.
2. Select this repository (or the `dist/md-pick` directory produced by `npm run build`).
3. Click the toolbar action or press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>M</kbd> on the page to activate the picker.
4. Click an element to copy it, or Shift-click multiple elements and press Enter.

The double-tap modifier shortcut becomes available after md-pick has been activated once on that page and remains available until the page reloads. This limitation avoids injecting code into every page automatically.

## Permissions and privacy

- `activeTab`: temporary access to the current tab only when you click md-pick or invoke its keyboard shortcut.
- `scripting`: injects the picker into that temporarily authorized tab on demand.
- `storage`: saves settings with Chrome sync.

md-pick requests no host permissions and has no always-running content script. Conversion happens locally in the current tab. Selected content is written only to your clipboard; the extension does not send page content or telemetry over the network. Chrome may sync settings through the signed-in browser profile. Browser-protected pages such as `chrome://` pages cannot be accessed.

## Development

Requires Node.js 20 or newer. There are no runtime or development dependencies.

```sh
npm test
npm run typecheck
npm run build
```

## License

[MIT](LICENSE)
