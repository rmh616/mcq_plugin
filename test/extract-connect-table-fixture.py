"""Extract visible Connect table-question markup, without site state or scripts.

Usage: python test/extract-connect-table-fixture.py <saved Connect HTML> [fixture-prefix]
"""
import sys
import re
import shutil
from pathlib import Path
from urllib.parse import unquote

from bs4 import BeautifulSoup, Comment

source = Path(sys.argv[1]).resolve()
target = Path(__file__).resolve().parent
prefix = sys.argv[2] if len(sys.argv) > 2 else 'connect-table'
if not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', prefix):
    raise ValueError('Invalid fixture prefix')
worksheet = BeautifulSoup(source.read_text(encoding='utf-8'), 'html.parser').select_one('.worksheet__main')
if worksheet is None:
    raise ValueError('No worksheet found')
for element in worksheet.select('script, noscript, .gaspar_audio__container, #goReactSpinner, [hidden], [aria-hidden="true"], .__mas_select_hint'):
    element.decompose()
for comment in worksheet.find_all(string=lambda value: isinstance(value, Comment)):
    comment.extract()
frames = worksheet.select('iframe.external[title="Assessment Tool iFrame"]')
for index, frame in enumerate(frames, 1):
    frame_source = source.parent / unquote(frame['src'])
    doc = BeautifulSoup(frame_source.read_text(encoding='utf-8'), 'html.parser')
    table = doc.select_one('#jQuerySheet table.jSheet')
    if table is None:
        raise ValueError('No worksheet table')
    for element in table.select('script, input, textarea'):
        element.decompose()
    for node in table.select('.__mas_select_hint'):
        node.decompose()
    for element in table.select('[class]'):
        element['class'] = [name for name in element['class'] if not name.startswith('__mcq_')]
    name = f'{prefix}-part-{index}-fixture.html'
    (target / name).write_text(
        '<!doctype html><meta charset="utf-8">'
        '<!-- Saved visible table only; site scripts and state omitted. -->'
        '<style>body{margin:0;font:14px sans-serif}td{border:1px solid #aaa}'
        'caption{display:none}.jSheetInPlaceEdit{display:block;width:100px;height:24px}</style>'
        '<body class="test-mode accountingtool_baseaccountingtool">'
        '<div id="jQuerySheet">' + str(table) + '</div></body>', encoding='utf-8')
    frame.attrs = {'class': ['external'], 'title': 'Assessment Tool iFrame', 'src': './' + name,
                   'width': frame.get('width', '600'), 'height': frame.get('height', '250')}
for element in worksheet.select('[id]'):
    del element['id']
for index, image in enumerate(worksheet.select('img'), 1):
    asset = source.parent / unquote(image['src'])
    name = f'{prefix}-image-{index}{asset.suffix}'
    shutil.copyfile(asset, target / 'vision-assets' / name)
    image['src'] = './vision-assets/' + name
(target / f'{prefix}-worksheet-fixture.html').write_text(
    '<!doctype html><meta charset="utf-8">'
    '<!-- Saved visible worksheet only; account data and scripts omitted. -->'
    + str(worksheet), encoding='utf-8')
print(f'Extracted worksheet and {len(frames)} visible tables')
