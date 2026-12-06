export interface RecordLine {row: number; cells: string[]}

type CsvError = {state: 'invalid'; issues: {row: number; code: 'limit' | 'value' | 'header'}[]};

export function readFocusCsvRecords(text: string, maxRows: number, maxColumns: number): RecordLine[] | CsvError {
  function invalid(code: CsvError['issues'][number]['code'], row: number): CsvError {
    return {state: 'invalid', issues: [{row, code}]};
  }
  const records: RecordLine[] = [];
  // Consume a complete cell and its separator. An absolute end check also rejects bare trailing CR.
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|(?![\s\S]))/y;
  let line = 1;
  let position = 0;
  while (position < text.length) {
    const row = line;
    if (records.length > maxRows) return invalid('limit', row);
    const cells: string[] = [];
    let delimiter: string;
    do {
      cell.lastIndex = position;
      const match = cell.exec(text);
      if (!match) return invalid(records.length ? 'value' : 'header', row);
      const quoted = match[1];
      if (quoted === undefined) cells.push(match[2]!);
      else {
        cells.push(quoted.replaceAll('""', '"'));
        for (let i = quoted.indexOf('\n'); i >= 0; i = quoted.indexOf('\n', i + 1)) line++;
      }
      delimiter = match[3]!;
      position = cell.lastIndex;
      if (delimiter === '\n' || delimiter === '\r\n') line++;
      if (delimiter === ',' && cells.length >= maxColumns) return invalid('limit', row);
    } while (delimiter === ',');
    records.push({row, cells});
  }
  return records;
}

// CSV readers can treat any of these delimiters as a new cell, even inside a quoted value.
// Exclude delimiters from the prefix so each segment is scanned at most once.
export const focusCsvFormula = /(?:^|[;,\t\r\n])(?:(?![\t\r\n])[\s\p{Cc}\p{Cf}"'])*[=+@\-＝＋＠－]/u;
