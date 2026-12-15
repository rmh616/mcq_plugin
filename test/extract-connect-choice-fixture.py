"""Extract a visible Connect native choice question and its referenced images.

Usage: python test/extract-connect-choice-fixture.py <saved Connect HTML> [fixture-prefix]
"""
import shutil
import sys
import re
from pathlib import Path
from urllib.parse import unquote

from bs4 import BeautifulSoup, Comment

source = Path(sys.argv[1]).resolve()
target = Path(__file__).resolve().parent
prefix = sys.argv[2] if len(sys.argv) > 2 else 'connect-choice'
if not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', prefix):
    raise ValueError('Invalid fixture prefix')
soup = BeautifulSoup(source.read_text(encoding='utf-8'), 'html.parser')
main = soup.select_one('main.l-main')
prompt = main.select_one('.question-wrap')
answers = main.select_one('.answers-wrap.multiple-choice, .answers-wrap.check-all-that-apply, .answers-wrap.boolean')
if prompt is None or answers is None:
    raise ValueError('No native Connect choice question')
parts = [prompt, answers]
image_index = 0
for part in parts:
    for element in part.select('script, noscript, style, .gaspar_audio__container, [hidden], [aria-hidden="true"]'):
        element.decompose()
    for element in part.select('.t-hidden'):
        if not element.find_parent('button', class_='answer--boolean'):
            element.decompose()
    for comment in part.find_all(string=lambda value: isinstance(value, Comment)):
        comment.extract()
    for element in [part, *part.select('*')]:
        for attr in list(element.attrs):
            if attr.startswith('data-') or attr.startswith('on'):
                del element[attr]
    for image in part.select('img'):
        image_index += 1
        name = f'connect-sales-option-{image_index}.jpg' if prefix == 'connect-choice' else f'{prefix}-image-{image_index}{Path(unquote(image["src"])).suffix}'
        shutil.copyfile(source.parent / unquote(image['src']), target / 'vision-assets' / name)
        image['src'] = './vision-assets/' + name
    for radio in part.select('input[type="radio"],input[type="checkbox"]'):
        radio.attrs.pop('checked', None)
    for element in part.select('.is-checked'):
        element['class'] = [name for name in element.get('class', []) if name != 'is-checked']
(target / f'{prefix}-fixture.html').write_text(
    '<!doctype html><meta charset="utf-8">'
    '<!-- Visible question, table and choices only; no account data or site state. -->'
    '<main class="l-main">' + ''.join(map(str, parts)) + '</main>', encoding='utf-8')
print(f'Extracted native choice question and {image_index} images')
