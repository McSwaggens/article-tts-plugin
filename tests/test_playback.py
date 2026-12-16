"""Runs tests/playback.js, which checks extension/background/player.js, in headless Firefox.

    uv run --no-project --with selenium python tests/test_playback.py
"""

import sys
from pathlib import Path

from firefox import firefox, source


def main() -> int:
    player = source("background/server-client.js", "background/stretch.js", "background/player.js")
    tests = Path(__file__).with_name("playback.js").read_text()
    with firefox() as driver:
        driver.set_script_timeout(60)
        results = driver.execute_async_script(
            f"const [player_source, done] = arguments;\n{tests}\n"
            "RunAll().then(done, e => done([['the tests themselves', String(e)]]));",
            player,
        )
    failed = [(name, error) for name, error in results if error]
    for name, error in failed:
        print(f"FAILED {name}\n{error}\n")
    print(f"{len(results) - len(failed)} of {len(results)} passed")
    return 1 if failed or not results else 0


if __name__ == "__main__":
    sys.exit(main())
