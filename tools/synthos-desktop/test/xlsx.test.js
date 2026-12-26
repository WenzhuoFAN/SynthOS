'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const ExcelJS = require('exceljs');
const { writeWorkbook } = require('../src/engine');

test('xlsx round trip preserves worksheets, headers, values and formatting', async t => {
  const folder = await fs.mkdtemp(path.join(__dirname, 'xlsx-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const output = path.join(folder, 'output.xlsx');
  await writeWorkbook(output, { sheets: [
    { name: '论文信息', columns: [{ header: '标题', width: 35 }, { header: '页码' }], rows: [['原文\n标题', 2], ['=1+1', null]] },
    { name: '未处理', columns: [{ header: '文件名' }, { header: '原因' }], rows: [['scan.pdf', '扫描件']] },
  ] });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(output);
  assert.deepEqual(workbook.worksheets.map(sheet => sheet.name), ['论文信息', '未处理']);
  const sheet = workbook.getWorksheet('论文信息');
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['标题', '页码']);
  assert.equal(sheet.getCell('A2').value, '原文\n标题');
  assert.equal(sheet.getCell('B2').value, 2);
  assert.equal(sheet.getCell('A3').value, '=1+1');
  assert.equal(sheet.getCell('B3').value, null);
  assert.equal(sheet.getCell('A1').font.bold, true);
  assert.equal(sheet.getCell('A2').alignment.wrapText, true);
  assert.equal(sheet.getColumn(1).width, 35);
  assert.equal(sheet.views[0].state, 'frozen');
  assert.equal(sheet.views[0].ySplit, 1);
  assert.deepEqual(workbook.getWorksheet('未处理').getRow(2).values.slice(1), ['scan.pdf', '扫描件']);
});
