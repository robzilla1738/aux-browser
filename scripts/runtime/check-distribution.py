#!/usr/bin/env python3
"""Run identical workflows against a staged or packaged runtime and an optional baseline."""
import argparse
import hashlib
import json
from pathlib import Path
import statistics
import subprocess
import tempfile
from time import perf_counter

DOCUMENTS = """
import hashlib, io, json, sys
import docx, openpyxl, pptx, tkinter, xlsxwriter
from PIL import Image
from lxml import etree

document = docx.Document()
document.add_paragraph('Aux runtime')
docx_bytes = io.BytesIO()
document.save(docx_bytes)
assert docx.Document(docx_bytes).paragraphs[0].text == 'Aux runtime'

slides = pptx.Presentation()
slides.slides.add_slide(slides.slide_layouts[6])
pptx_bytes = io.BytesIO()
slides.save(pptx_bytes)
assert len(pptx.Presentation(pptx_bytes).slides) == 1

xlsx_bytes = io.BytesIO()
with xlsxwriter.Workbook(xlsx_bytes) as sheets:
    sheets.add_worksheet().write(0, 0, 'Aux runtime')
assert openpyxl.load_workbook(xlsx_bytes).active['A1'].value == 'Aux runtime'

image_hashes = {}
for format in ('PNG', 'TIFF', 'JPEG', 'AVIF'):
    data = io.BytesIO()
    Image.radial_gradient('L').resize((32, 32)).convert('RGB').save(data, format=format)
    image_hashes[format] = hashlib.sha256(Image.open(data).tobytes()).hexdigest()

tcl = tkinter.Tcl()
assert [tcl.eval(f'package require {name}') for name in ('Thread', 'Itcl')] == ['3.0.4', '4.3.5']
assert etree.XML('<a><b>你好</b></a>'.encode()).xpath('string(b)') == '你好'
print(json.dumps({'python': list(sys.version_info[:3]), 'images': image_hashes}))
"""
NODE = """
const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync(':memory:');
if (db.prepare('select 13 as n').get().n !== 13) process.exit(1);
console.log(process.version);
"""


def workflows(runtime: Path, fixture: Path, work: Path) -> tuple[dict, dict]:
    tool = runtime / 'bin'
    env = {'PATH': str(tool) + ':/usr/bin:/bin', 'HOME': str(work), 'TMPDIR': str(work),
           'LC_ALL': 'en_US.UTF-8', 'PYTHONDONTWRITEBYTECODE': '1', 'AUX_SKILL_RUNTIME_TMP': str(work)}
    commands = {
        'node': [tool / 'node', '-e', NODE],
        'npm': [tool / 'npm', '--version'],
        'npx': [tool / 'npx', '--version'],
        'pythonDocuments': [tool / 'python', '-B', '-c', DOCUMENTS],
        'pip': [tool / 'pip', '--version'],
        'ripgrep': [tool / 'rg', '-oP', r'node(?=_url)', runtime / 'manifest.txt'],
        'pdfText': [tool / 'pdftotext', fixture, '-'],
        'pdfImage': [tool / 'pdftoppm', '-f', '1', '-l', '1', '-scale-to', '100', fixture],
        'pdfInfo': [tool / 'pdfinfo', fixture],
        'recording': [runtime / 'native/bin/ffmpeg', '-version'],
    }
    return commands, env


def compare(inputs: dict, fixture: Path, temporary: Path, rounds: int) -> dict:
    runs = {}
    for label, runtime in inputs.items():
        scratch = temporary / label
        scratch.mkdir()
        runs[label] = workflows(runtime, fixture, scratch)

    result = {label: {} for label in runs}
    names = next(iter(runs.values()))[0]
    for name in names:
        durations = {label: [] for label in runs}
        outputs = {label: set() for label in runs}
        labels = list(runs)
        for repetition in range(rounds + 1):
            for label in labels:
                commands, env = runs[label]
                start = perf_counter()
                run = subprocess.run(commands[name], env=env, capture_output=True)
                elapsed = (perf_counter() - start) * 1000
                if run.returncode:
                    raise SystemExit(f'{label} {name}: {run.stderr.decode(errors="replace").strip()}')
                response = run.stdout.replace(str(inputs[label]).encode(), b'<runtime>')
                outputs[label].add(hashlib.sha256(response).hexdigest())
                if repetition:
                    durations[label].append(round(elapsed, 2))
            labels.reverse()
        for label, response in outputs.items():
            if len(response) != 1:
                raise SystemExit(f'{label} {name}: output changed between runs')
            elapsed = durations[label]
            result[label][name] = {'outputSha256': response.pop(), 'elapsedMs': elapsed, 'medianMs': statistics.median(elapsed)}
    return result

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--runtime', type=Path, required=True)
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--pdf', type=Path, required=True)
    parser.add_argument('--rounds', type=int, default=3)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error('--rounds must be at least 1')
    inputs = {'runtime': args.runtime.resolve()}
    if args.baseline:
        inputs['baseline'] = args.baseline.resolve()
    with tempfile.TemporaryDirectory(prefix='aux-runtime-verification-') as temporary:
        results = compare(inputs, args.pdf.resolve(), Path(temporary), args.rounds)
        print(json.dumps(results, indent=2))
    if args.baseline:
        differences = [name for name, record in results['runtime'].items()
                       if record['outputSha256'] != results['baseline'][name]['outputSha256']]
        if differences:
            raise SystemExit(f'Workflow output changed: {", ".join(differences)}')
