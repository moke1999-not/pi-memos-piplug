import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import backup from '../backup.cjs';
import { createDocumentExtractor } from '../document-converter.mjs';
import { createManager } from '../memos-manager.mjs';

const rows = [{ kind: 'text', memoryId: 'sample', text: 'backup sample' }];
test('content snapshot rejects corrupt and incomplete backups and marks ambiguous writes', async () => {
  const encoded = backup.encodeBackup(rows, { cubeId: 'source' });
  assert.deepEqual(backup.decodeBackup(encoded), rows);
  assert.throws(() => backup.decodeBackup(encoded.replace('backup sample', 'changed')), /校验/);
  await assert.rejects(backup.collectBackup(async () => ({ total: 2, memories: [] })), /不完整/);
  const result = await backup.restoreBackup(rows, async () => { throw new Error('interrupted'); });
  assert.equal(result.uncertainIndex, 0);
  assert.equal(result.completed, 0);
  assert.equal(result.retryRequiresReadback, true);
  assert.equal((await backup.restoreBackup(rows, async () => 1)).done, true);
});

test('manager authenticates local lifecycle requests and refuses caller-supplied commands', async () => {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-manager-test-'));
  const commands = [];
  const manager = await createManager({ dataDir, npmCli: null, spawn(file, args, options) {
    commands.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => child.emit('close', 0));
    return child;
  } });
  try {
    const { port } = await manager.listen(0);
    const url = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(url + '/health')).status, 401);
    const token = (await readFile(join(dataDir, 'manager/token'), 'utf8')).trim();
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    assert.equal((await fetch(url + '/health', { headers: { ...headers, Origin: url } })).status, 401);
    assert.equal((await fetch(url + '/health', { headers })).status, 200);
    const call = async (action, args) => fetch(url + '/v1/manage', { method: 'POST', headers, body: JSON.stringify({ action, args }) });
    assert.equal((await call('start', { service: 'rest', command: 'untrusted' })).status, 400);
    const start = await call('start', { service: 'rest' });
    assert.equal(start.status, 409);
    assert.equal((await start.json()).error, 'rest_configuration_changed');
    const stop = await fetch(url + '/v1/manage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stop', args: { service: 'rest' } }) });
    assert.equal(stop.status, 401);
    await stop.body.cancel();
    assert.deepEqual(commands, []);
  } finally { await manager.close(); await rm(dataDir, { recursive: true, force: true }); }
});

const python = process.env.MEMOS_TEST_DOCUMENT_PYTHON;
test('bounded converter parses real PDF and Office files', { skip: !python }, async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'memos-documents-test-'));
  try {
    execFileSync(python, ['-I', '-B', '-c', `
from pathlib import Path
import sys
from docx import Document
from openpyxl import Workbook
from pptx import Presentation
from pptx.util import Inches
from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject
base = Path(sys.argv[1])
text = 'MemOS parser sample'
d = Document(); d.add_paragraph(text); d.save(base / 'sample.docx')
w = Workbook(); w.active['A1'] = text; w.save(base / 'sample.xlsx')
s = Presentation(); sl = s.slides.add_slide(s.slide_layouts[6]); sl.shapes.add_textbox(Inches(0), Inches(0), Inches(3), Inches(1)).text = text; s.save(base / 'sample.pptx')
p = PdfWriter(); page = p.add_blank_page(200, 200)
font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'), NameObject('/BaseFont'): NameObject('/Helvetica')})
page[NameObject('/Resources')] = DictionaryObject({NameObject('/Font'): DictionaryObject({NameObject('/F1'): font})})
stream = DecodedStreamObject(); stream.set_data(b'BT /F1 12 Tf 25 100 Td (MemOS parser sample) Tj ET'); page[NameObject('/Contents')] = p._add_object(stream)
p.write(base / 'sample.pdf')
p.add_attachment('fixture.bin', b'x' * (8 * 1024 * 1024 + 1))
if len(sys.argv) > 2: p.write(Path(sys.argv[2]))
`, dir, ...(process.env.MEMOS_TEST_PDF_OUT ? [process.env.MEMOS_TEST_PDF_OUT] : [])]);
    const extract = createDocumentExtractor({ executable: python });
    for (const extension of ['pdf', 'docx', 'xlsx', 'pptx']) {
      const filename = 'sample.' + extension;
      assert.match((await extract({ filename, bytes: await readFile(join(dir, filename)) })).text, /MemOS parser sample/);
    }
    await assert.rejects(extract({ filename: 'sample.pdf', bytes: Buffer.from('invalid') }), { code: 'SIGNATURE_MISMATCH' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
