# Repository Guidelines

## Project Structure & Module Organization

- `extension/background/` owns playback, prefetch, and server requests; `content/` extracts articles and highlights sentences; `popup/` contains toolbar controls.
- `extension/manifest.json` defines permissions, Firefox compatibility, and package version. Assets live in `icons/`; `vendor/` contains Mozilla Readability and should remain unchanged unless deliberately upgrading it.
- `server/src/tts_server/` contains FastAPI routes (`main.py`), model loading and synthesis (`engine.py`), model/voice definitions (`registry.py`), and WAV encoding (`wavio.py`).
- `scripts/package.sh` packages the extension; `server/launchd/` provides macOS startup installation. `tests/` holds the automated checks.

## Build, Test, and Development Commands

Use macOS on Apple Silicon, Python 3.12 through `uv`, and Firefox 140+.

- `uv --directory server run tts-server`: install dependencies as needed and start the API at `127.0.0.1:8765`. Model weights download on first use.
- Load `extension/manifest.json` through **Load Temporary Add-on** at `about:debugging#/runtime/this-firefox`; reload the extension after edits.
- `scripts/package.sh`: create `dist/local-reader-tts-<version>.zip` for Mozilla signing. Requires `python3` and `zip`; no JavaScript build step exists.
- `curl -sf http://127.0.0.1:8765/health`: check server availability.
- `server/launchd/install-launchd.sh`: optionally install and load a login LaunchAgent; this changes local startup configuration.

## Coding Style & Naming Conventions

Prefer tabs, CamelCase functions/types, snake_case variables, and early returns or continue/break over unnecessary `else` branches in new code. Existing JavaScript uses two-space indentation and camelCase; Python uses four spaces and snake_case functions. Preserve surrounding conventions for small edits, retain Python's space indentation, and avoid unrelated renaming. No formatter or linter is configured.

## Testing Guidelines

Automated checks cover how text is split and spoken, playback, and article extraction; there is no coverage threshold. GitHub runs them on pull requests and on pushes to `master`. Add a case when you change what they cover:

- `uv --directory server run python ../tests/test_spoken.py`: what the server sends to the voice.
- `uv run --no-project --with selenium python tests/test_sentences.py`: where the extension ends sentences, in headless Firefox.
- `uv run --no-project --with selenium python tests/test_playback.py`: pausing, skipping, speed changes and lost servers, with a fake server, audio and clock. The cases are in `tests/playback.js`.
- `uv run --no-project --with selenium python tests/test_extraction.py`: what is read from a page, what is highlighted, and where reading starts.

Also run the README's `/speak` smoke test and listen to the generated WAV. For extension changes, verify article extraction, highlighting, play/pause, sentence skipping, speed, voice selection, and playback across tabs. Test on normal article pages; Firefox blocks extensions in Reader View. Record checks and results in the PR.

## Commit & Pull Request Guidelines

The short Git history uses descriptive subjects such as “Prepare repo for GitHub: license, packaging script, portable launchd installer”; no enforced prefix convention exists. Keep commits focused. PRs should explain behavior changes, link relevant issues, describe validation, and include screenshots for visible UI changes.

## Architecture & Configuration

Keep the API bound to loopback and preserve serialized MLX generation. Exclude virtual environments, model weights, and generated packages from commits. Update `server/uv.lock` alongside dependency changes.
