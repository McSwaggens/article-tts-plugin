# Local Reader TTS

Read articles aloud in Firefox with a high-quality **local** neural TTS model.
No cloud, no accounts, no robotic built-in browser voices — synthesis runs
entirely on your own machine.

- **`server/`** — a small FastAPI service on `127.0.0.1:8765` that runs
  [Drama 3](https://huggingface.co/mlx-community/fish-audio-drama-3-4bit) on
  Apple Silicon via [mlx-audio](https://github.com/Blaizzy/mlx-audio).
- **`extension/`** — a Firefox extension that extracts the article with
  Mozilla's Readability.js (the same library Reader View uses), streams
  per-sentence audio from the server with prefetch, highlights the sentence
  being read, and gives you play/pause, sentence skip, speed control, and a
  voice picker. Audio keeps playing while you browse other tabs.

## Requirements

- macOS on Apple Silicon (M-series) with enough memory for the voice model,
  which holds about 25 GB once loaded
- [uv](https://docs.astral.sh/uv/) (`brew install uv`)
- Firefox 140+

## Run the server

```sh
uv --directory server run tts-server
```

`uv` fetches Python 3.12 and all dependencies on first run. Model weights
download from Hugging Face to `~/.cache/huggingface` on first use
(Drama 3 ≈ 24 GB, word timing ≈ 1.6 GB); after that everything works offline. The
popup shows download progress. Complete downloads are used as they are and are
never updated automatically.

Set `TTS_PORT` to run on a port other than 8765. The server frees the models'
memory after 15 minutes without speech, and loads them again when needed; set
`TTS_IDLE_MINUTES` to change that, or to `0` to keep them loaded.

### Auto-start at login (optional)

```sh
server/launchd/install-launchd.sh
```

Installs and loads a LaunchAgent; logs go to `~/Library/Logs/tts-server.log`.

## Install the extension

**Quick (temporary):** open `about:debugging#/runtime/this-firefox` →
**Load Temporary Add-on…** → pick `extension/manifest.json`. Temporary add-ons
disappear when Firefox quits.

**Permanent:** release Firefox only permanently installs Mozilla-signed
extensions. Build the package with `scripts/package.sh`, upload the zip at
[addons.mozilla.org](https://addons.mozilla.org/developers/) under
**"On your own"** (unlisted self-distribution — nothing is published), download
the signed `.xpi`, and drag it into Firefox. Signed `.xpi`s may also be
attached to this repo's Releases.

## Usage

Open an article, click the toolbar speaker icon, press ▶.

Without opening the popup:

- **Right-click → Read aloud** starts the article at the word under the pointer,
  or at the one word you selected, and reads on from there. On an image or gap
  inside the article it starts at the next sentence; outside the article it
  tells you so and reads nothing.
- **Select more than one word first** and the same item reads only the
  selection, on any normal page, article or not. Text selected in a form field
  or an embedded frame is read without highlighting.
- **Keyboard shortcuts** (on a Mac, Alt is ⌥ Option):

  | Shortcut | Action |
  |---|---|
  | `Alt+Shift+P` | Play / pause; reads the current tab's article when idle |
  | `Alt+Shift+.` | Next sentence |
  | `Alt+Shift+,` | Previous sentence |

  Change them in `about:addons` → gear menu → **Manage Extension Shortcuts**.

If one of these fails, a message appears in the page and the toolbar icon shows
a "!" badge with the reason in its tooltip. On pages Firefox protects (such as
`about:` pages) only the badge is possible, so pin the icon to the toolbar to
see it.

More details:

- **Switching articles**: open the popup on another page and press **Read this
  page**. ▶/⏸ keep controlling the article already being read, and **Go to that
  tab** takes you back to it.
- Use the extension on the **normal** page, not in Reader View — Firefox
  blocks all extensions inside `about:reader`, so this extension does its own
  reader-style extraction instead.
- **Voices**: Drama 3 comes with two narrators, and `narrator-8` is the
  default. They are synthetic reference clips in
  `server/src/tts_server/voices/`. The model is covered by the
  [Fish Audio Community License](https://huggingface.co/mlx-community/fish-audio-drama-3-4bit/blob/main/LICENSE).
- **Speed**: the extension stretches the audio, so the pitch stays the same.
- **Word highlighting**: the word being spoken is marked within its sentence.
  The server times the words with Whisper, which adds about 0.2 s per sentence
  and downloads once (≈ 1.6 GB) in the background the first time you play
  something. Until it is ready, only sentences are highlighted.
- **Pronunciation**: units such as `nm`, `ft` and `kts` and abbreviations such as
  `Supt.` and `Blvd.` are spelled out for the voice, and footnote marks such as `[1]` are left out. Add names it gets wrong
  to `NAMES` in `server/src/tts_server/spoken.py`.
- **Image captions** are never read, unless you select one and use **Read
  aloud**.
- **Code blocks and tables** are skipped unless you tick them under **More
  options** in the popup. Each choice is remembered and applies the next time
  reading starts; to apply it to the current article, press ⏹ and then ▶.
  Inline code within a sentence is always read, and so are tables that only
  lay out the page. Small tables with no header row or caption can look like
  layout, so they may still be read.
- A sentence that fails to synthesize is retried once, then skipped — one bad
  sentence won't kill a long article.
- Loading Drama 3 takes around ten seconds; after that generation stays ahead
  of playback. Opening the popup starts loading it so it is ready
  sooner. This uses memory even if you never press ▶; untick **Load voice model
  when this popup opens** to turn it off. It never starts a first-use download.

## Server API

| Endpoint | Description |
|---|---|
| `GET /health` | `{status, loaded, loading, cached, downloads, errors}`, see below |
| `GET /voices` | models + voices + defaults |
| `POST /warmup {"model","words"}` | load a model in the background; `words: true` also loads the word-timing model if it is downloaded |
| `POST /speak {"text","model","voice","speed","words","context"}` | returns `audio/wav`; `context` is more of the article, used to tell whether `nm` means nautical miles or nanometers; headers `X-Applied-Speed`, `X-Sample-Rate`, `X-Words`. With `words: true`, `X-Words` lists `[start, end, ms]` per word (UTF-16 offsets into the text, and when it starts), or `[]` if timings are not available yet. `503` if the model can't be downloaded or loaded, with `detail: {code, stage, message}` |

`GET /health` fields, all keyed by or listing model ids:

- `loaded`: in memory.
- `loading`: being prepared, which covers downloading, waiting and loading.
- `cached`: can be loaded without downloading weights.
- `downloads`: the models in `loading` that are still downloading, as
  `{"drama3": {"downloaded_bytes", "total_bytes"}}`. `total_bytes` is `null`
  when the size is unknown.
- `errors`: the last failed attempt, as `{"drama3": {"stage", "message"}}` with
  stage `download` or `load`. Cleared when the model is requested again.

Smoke test:

```sh
curl -sf -X POST http://127.0.0.1:8765/speak \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello from the local server.","model":"drama3","voice":"narrator-8"}' \
  -o /tmp/t.wav && afplay /tmp/t.wav
```

## Troubleshooting

- **Popup says "TTS server is not running"** — from the folder you cloned this
  project into, run `uv --directory server run tts-server` (the popup's
  **Copy** button copies it). The popup reconnects by itself while it is open,
  or hit **Retry** to check right away.
- **The server stopped in the middle of an article** — your place is kept.
  Start the server again and press ▶ (or **Retry**) to continue from the same
  sentence. Reconnecting on its own never starts audio. Closing or navigating
  the article's tab does lose the place.
- **"Firefox blocks extensions in Reader View"** — exit Reader View (the X in
  the page's left toolbar) and press play on the normal page.
- **"Couldn't find an article on this page"** — the page didn't pass
  Readability's article detection (dashboards, web apps, index pages).
- **"Only code blocks or tables were found here"** — everything readable on the
  page is being skipped; tick them under **More options** in the popup
  and press play again.

## License

MIT (see [LICENSE](LICENSE)). Vendored Readability.js is Apache 2.0 from
[mozilla/readability](https://github.com/mozilla/readability).
