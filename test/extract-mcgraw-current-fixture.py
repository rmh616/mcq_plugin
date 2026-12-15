"""Extract only visible question/navigation DOM; never copy site scripts or account state.

Usage: python test/extract-mcgraw-current-fixture.py <saved HTML> [fixture basename.html]
Requires BeautifulSoup, used only by this optional fixture extraction script.
"""
from pathlib import Path
from bs4 import BeautifulSoup, Comment
import sys

source = BeautifulSoup(Path(sys.argv[1]).read_text(encoding="utf-8"), "html.parser")
parts = [source.select_one("awd-probe"), source.select_one("awd-navigation-bar")]
if any(part is None for part in parts):
    raise SystemExit("Missing visible McGraw question/navigation components")
allowed = {"class", "id", "type", "name", "role", "for", "disabled", "readonly", "checked", "maxlength", "data-automation-id", "data-probe-id"}
for part in parts:
    for node in part.select('script,style,iframe,input[type="hidden"],[hidden],[aria-hidden="true"]'):
        # MathJax's visible math is aria-hidden because it supplies separate speech.
        if node.name == 'mjx-math' and node.find_parent('mjx-container'):
            continue
        node.decompose()
    for comment in part.find_all(string=lambda text: isinstance(text, Comment)):
        comment.extract()
    for node in [part, *part.find_all(True)]:
        for key in list(node.attrs):
            if key not in allowed and not key.startswith("aria-"):
                del node[key]
basename = sys.argv[2] if len(sys.argv) > 2 else "mcgraw-current-question-fixture.html"
if Path(basename).name != basename or Path(basename).suffix != ".html":
    raise SystemExit("Expected an HTML fixture basename")
output = Path(__file__).with_name(basename)
output.write_text("<!-- Visible question and navigation from the supplied McGraw save. No site scripts or account data. -->\n" + "\n".join(part.prettify() for part in parts), encoding="utf-8")
print("Extracted question and navigation only:", output.name)
