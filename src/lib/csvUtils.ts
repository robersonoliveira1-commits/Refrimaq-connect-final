export const CSV_UTF8_BOM = '\uFEFF';

export interface CsvBuildOptions {
  /** Delimiter character (defaults to ';' for PT-BR Excel compatibility). */
  delimiter?: string;
  /** Line ending (defaults to '\n'). */
  lineEnding?: '\n' | '\r\n';
  /** When true, replaces internal line breaks with ' | ' instead of quoting multiline cells. */
  flattenNewlines?: boolean;
}

/**
 * Escapes a single CSV cell following PT-BR Excel rules (semicolon delimiter).
 */
export function escapeCsvCell(value: unknown, options: Pick<CsvBuildOptions, 'delimiter' | 'flattenNewlines'> = {}): string {
  const delimiter = options.delimiter ?? ';';
  const raw = value === null || value === undefined ? '' : String(value);
  if (!raw) return '';

  const text = options.flattenNewlines ? raw.replace(/\r?\n/g, ' | ') : raw;
  if (
    text.includes(delimiter) ||
    text.includes('"') ||
    (!options.flattenNewlines && (text.includes('\n') || text.includes('\r')))
  ) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Builds a UTF-8 BOM CSV string ready for Excel PT-BR.
 */
export function buildCsvWithBom(
  header: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<unknown>>,
  options: CsvBuildOptions = {}
): string {
  const delimiter = options.delimiter ?? ';';
  const lineEnding = options.lineEnding ?? '\n';
  const cellOpts = { delimiter, flattenNewlines: options.flattenNewlines };

  const headerLine = header.map(col => escapeCsvCell(col, cellOpts)).join(delimiter);
  const bodyLines = rows.map(row => row.map(cell => escapeCsvCell(cell, cellOpts)).join(delimiter));
  return CSV_UTF8_BOM + [headerLine, ...bodyLines].join(lineEnding);
}
