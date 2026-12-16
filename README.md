# Local Reader TTS

A Firefox extension that reads articles aloud with a neural voice running
entirely on your Mac. It highlights each word as it is spoken and keeps playing
while you browse other tabs.

## Requirements

- Apple Silicon Mac with about 25 GB of memory free for the voice model
- Firefox 140+
- [uv](https://docs.astral.sh/uv/) (`brew install uv`)

## Setup

**1. Start the server**

```sh
uv --directory server run tts-server
```

The first time you play something, it downloads about 26 GB of models. After
that it works offline. To start the server at login, run
`server/launchd/install-launchd.sh`.

**2. Load the extension**

Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…**
and pick `extension/manifest.json`. Firefox removes it when it quits.

To install it permanently, run `scripts/package.sh`, have the zip signed at
[addons.mozilla.org](https://addons.mozilla.org/developers/) under **On your
own**, and drag the signed `.xpi` into Firefox.

## Usage

Open an article, click the toolbar icon and press ▶. Or right-click a word and
choose **Read aloud** to start there; with more text selected, it reads only the
selection.

| Shortcut | Action |
|---|---|
| `Alt+Shift+P` | Play / pause |
| `Alt+Shift+.` | Next sentence |
| `Alt+Shift+,` | Previous sentence |

Code blocks and tables are skipped unless you turn them on under **More
options** in the popup.

## Troubleshooting

- **"TTS server is not running"**: start the server as above. Your place in the
  article is kept as long as its tab stays open.
- **Nothing happens in Reader View**: Firefox blocks extensions there. Use the
  normal page.
- **A "!" on the toolbar icon**: hover over it to see what went wrong.
- **A name is mispronounced**: add it to `NAMES` in
  `server/src/tts_server/spoken.py`.

## Development

The server frees the models after 15 idle minutes; set `TTS_IDLE_MINUTES` to
change that (`0` keeps them loaded). While it runs, its API is documented at
<http://127.0.0.1:8765/docs>. To test it:

```sh
curl -sf -X POST http://127.0.0.1:8765/speak \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello from the local server."}' \
  -o /tmp/t.wav && afplay /tmp/t.wav
```

See [AGENTS.md](AGENTS.md) for the code layout and tests.

## License

[MIT](LICENSE). The voice model, [Drama 3](https://huggingface.co/mlx-community/fish-audio-drama-3-4bit),
has its own [license](https://huggingface.co/mlx-community/fish-audio-drama-3-4bit/blob/main/LICENSE),
and [Readability.js](https://github.com/mozilla/readability) is Apache 2.0.
