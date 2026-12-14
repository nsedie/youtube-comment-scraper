# YouTube Comment Scraper

A Chrome extension for collecting comments and replies from YouTube videos, Shorts, and live video pages. It collects top-level comments newest first and exports the results as JSON, UTF-8 CSV, or Excel (XLSX).

## Install in Chrome

1. Download the extension ZIP under **Assets** on the [latest release](https://github.com/nsedie/youtube-comment-scraper/releases/latest) page.
2. Extract the ZIP to a folder you plan to keep.
3. Open `chrome://extensions` and enable **Developer mode**.
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Refresh any YouTube tabs that were already open.

You can also load a checkout of this repository directly. There is no build step.

## Collect and export comments

1. Open a video or Short in YouTube and click **YouTube Comment Scraper** in Chrome's Extensions menu.
2. Set **Max top-level comments** or leave it blank to collect all available threads. Replies are optional and do not count toward that limit.
3. Click **Scrape comments** and keep the video tab open. When the status reads **Ready**, download JSON, CSV, or XLSX, or copy JSON or CSV to the clipboard.

The spreadsheet includes author names, comment text, likes, timestamps, and links back to YouTube. The parent comment ID connects each reply to its thread. For live video pages, the extension collects video comments, not live chat.

If a Short's comments do not load, open the comments panel manually and try again. Results depend on what YouTube makes available to your session.

## Data and permissions

The extension uses the active YouTube tab and your existing YouTube session to request comments. It uses Chrome's downloads API to save exports and local storage for settings. **Cache results by video** is off by default. If you enable it, you can remove stored results with **Clear cached results**.

XLSX export uses [SheetJS Community Edition](https://sheetjs.com/) 0.18.5. Its [Apache 2.0 license](vendor/xlsx.LICENSE.txt) is included alongside the bundled library.
