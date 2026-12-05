/**
 * CSV helpers — parsing for the disbursement drop zone and export for
 * report downloads (Wave task SD-T01).
 */

/** RFC-4180-ish single character CSV line parser. Handles quoted fields. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  const pushField = () => {
    row.push(field)
    field = ''
  }
  const pushRow = () => {
    pushField()
    if (row.some(c => c !== '')) rows.push(row)
    row = []
  }

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += c
      }
    } else if (c === '"') {
      inQuotes = true
    } else if (c === ',') {
      pushField()
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      pushRow()
    } else {
      field += c
    }
  }
  pushRow()
  return rows
}

/** Convert CSV text to records keyed by the header row. */
export function csvToRecords(text: string): Record<string, string>[] {
  const rows = parseCsv(text.trim())
  if (rows.length < 2) return []
  const [header, ...body] = rows
  return body.map(cells => {
    const record: Record<string, string> = {}
    header.forEach((key, i) => {
      record[key.trim().toLowerCase()] = (cells[i] ?? '').trim()
    })
    return record
  })
}

function escapeCsvCell(value: unknown): string {
  const s = String(value ?? '')
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

/** Serialise rows (array of flat objects) to CSV text. */
export function toCsv(
  rows: Array<Record<string, string | number>>,
  columns: string[],
): string {
  const lines = [columns.map(escapeCsvCell).join(',')]
  for (const row of rows) {
    lines.push(columns.map(col => escapeCsvCell(row[col])).join(','))
  }
  return lines.join('\n')
}

/** Trigger a browser download of the given rows as a CSV file. */
export function downloadCsv(
  filename: string,
  rows: Array<Record<string, string | number>>,
  columns: string[],
): void {
  const blob = new Blob([toCsv(rows, columns)], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename.endsWith('.csv') ? filename : `${filename}.csv`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}
