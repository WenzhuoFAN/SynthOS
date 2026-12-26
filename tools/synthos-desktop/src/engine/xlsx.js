'use strict';

function createWorkbook({ sheets }) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  for (const { name, columns, rows } of sheets) {
    const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = columns.map(({ header, width }) => ({ header, width: width ?? 24, style: { alignment: { vertical: 'top', wrapText: true } } }));
    const heading = sheet.getRow(1);
    heading.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    heading.height = 24;
    heading.eachCell(cell => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF294262' } };
      cell.alignment = { vertical: 'middle', indent: 1 };
    });
    sheet.addRows(rows);
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, sheet.rowCount), column: columns.length } };
  }
  return workbook;
}

const writeWorkbook = (filePath, options) => createWorkbook(options).xlsx.writeFile(filePath);
const workbookBytes = options => createWorkbook(options).xlsx.writeBuffer();

module.exports = { writeWorkbook, workbookBytes };
