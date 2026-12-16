"""Headless Firefox for the checks of the extension's code."""

from contextlib import contextmanager
from pathlib import Path

from selenium import webdriver

EXTENSION = Path(__file__).parent.parent / "extension"


def source(*files: str) -> str:
    return "\n".join((EXTENSION / f).read_text() for f in files)


# Loads the content script into the page. send(message) then does what a message
# from the background page would, and returns the answer. `clicked` is the
# element that the context menu reports.
READER = (
    "const module = undefined; let receive, answer, clicked = null;"
    "window.__ttsInjected = false;"
    "const browser = {menus: {getTargetElement: () => clicked},"
    "  runtime: {connect: () => ({onDisconnect: {addListener() {}},"
    "    onMessage: {addListener(f) { receive = f; }}, postMessage(m) { answer = m; }})}};"
    "const send = m => { answer = null; receive(m); return answer; };\n"
    + source("vendor/Readability-readerable.js", "vendor/Readability.js", "content/reader.js")
    + "\n"
)


@contextmanager
def firefox():
    options = webdriver.FirefoxOptions()
    options.add_argument("-headless")
    driver = webdriver.Firefox(options=options)
    try:
        driver.get("data:text/html,<body></body>")
        yield driver
    finally:
        driver.quit()
