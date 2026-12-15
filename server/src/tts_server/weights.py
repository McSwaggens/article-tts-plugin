"""Model weights in the Hugging Face cache: lookup, and download with progress."""

import errno
import logging
import threading
from pathlib import Path

import httpx
from huggingface_hub import get_cached_repo_tree, snapshot_download
from huggingface_hub.errors import (
    CachedRepoTreeNotFoundError,
    HfHubHTTPError,
    LocalEntryNotFoundError,
)
from huggingface_hub.utils import tqdm as hf_tqdm

log = logging.getLogger("tts-server")

# Same files mlx-audio fetches when given a repo id. Copied because importing
# mlx_audio is slow and /health needs this.
ALLOW_PATTERNS = [
    "*.json",
    "*.safetensors",
    "*.py",
    "*.model",
    "*.tiktoken",
    "*.txt",
    "*.jinja",
    "*.jsonl",
    "*.yaml",
    "*.npz",
    "*.pth",
]


class Progress:
    """Bytes fetched so far. `total` is None while (or if) it is unknown."""

    def __init__(self):
        self.downloaded = 0
        self.total: int | None = None


def cached_path(repo: str) -> Path | None:
    """Local snapshot of the repo if it is known to be complete, without
    touching the network."""
    try:
        # Without the cached file listing, snapshot_download can't tell a
        # partial snapshot from a complete one, so treat that as not cached.
        get_cached_repo_tree(repo)
        return Path(snapshot_download(repo, allow_patterns=ALLOW_PATTERNS, local_files_only=True))
    except (CachedRepoTreeNotFoundError, LocalEntryNotFoundError, OSError, ValueError):
        return None


def download(repo: str, progress: Progress) -> Path:
    """Download whatever is missing from the cache, updating `progress`."""
    try:
        files = snapshot_download(repo, allow_patterns=ALLOW_PATTERNS, dry_run=True)
        progress.total = sum(f.file_size for f in files if f.will_download)
    except Exception as e:
        # Progress is then shown without a total. If the Hub is unreachable the
        # real call below reports it, or falls back to an existing snapshot.
        log.warning("could not determine download size of %s: %s", repo, e)

    lock = threading.Lock()

    class ProgressBar(hf_tqdm):
        """Still a normal console bar. snapshot_download makes one bar for bytes
        received and one for bytes written, plus one counting files; either
        byte bar may lag, so report the one that is ahead."""

        def __init__(self, *args, **kwargs):
            self._counts_bytes = kwargs.get("unit") == "B"
            self._bytes = 0
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            if self._counts_bytes:
                with lock:
                    self._bytes += n or 0
                    done = max(progress.downloaded, int(self._bytes))
                    progress.downloaded = done if progress.total is None else min(done, progress.total)
            return super().update(n)

    return Path(snapshot_download(repo, allow_patterns=ALLOW_PATTERNS, tqdm_class=ProgressBar))


def describe_error(e: Exception) -> str:
    """One user-facing sentence for a failed download."""
    if isinstance(e, LocalEntryNotFoundError) and isinstance(e.__cause__, HfHubHTTPError):
        e = e.__cause__  # the Hub answered, and there was no local copy to fall back to
    if isinstance(e, OSError) and e.errno == errno.ENOSPC:
        return "not enough free disk space."
    if isinstance(e, HfHubHTTPError):
        return f"Hugging Face returned HTTP {e.response.status_code}."
    if isinstance(e, (LocalEntryNotFoundError, httpx.TransportError)):
        return "Hugging Face could not be reached. Check your internet connection."
    return f"{type(e).__name__}. See the server log."
