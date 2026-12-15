"""Extract public matching markup only, without scripts, account data or site state."""
from pathlib import Path
import sys
from bs4 import BeautifulSoup, Comment

source = BeautifulSoup(Path(sys.argv[1]).read_text(encoding="utf-8"), "html.parser")
item = source.select_one("awd-probe .awd-probe-type-matching")
nav = source.select_one("awd-navigation-bar")
if item is None or nav is None:
    raise SystemExit("Missing matching question or navigation")
allowed = {"class", "id", "type", "role", "disabled", "tabindex", "draggable",
           "data-item-key", "data-drop-target-for-element", "data-automation-id"}
for part in (item, nav):
    for node in part.select('script,style,iframe,input[type="hidden"],[hidden]'):
        node.decompose()
    for comment in part.find_all(string=lambda value: isinstance(value, Comment)):
        comment.extract()
    for node in [part, *part.find_all(True)]:
        for key in list(node.attrs):
            if key not in allowed and not key.startswith("aria-"):
                del node[key]
output = Path(__file__).with_name("mcgraw-matching-fixture.html")
output.write_text("<!-- Public matching question/navigation from the attachment; no scripts or account state. -->\n"
                  + "<awd-probe>\n" + item.prettify() + "\n</awd-probe>\n" + nav.prettify(), encoding="utf-8")
print(output.name)
