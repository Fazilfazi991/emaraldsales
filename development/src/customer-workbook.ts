import { z } from "zod";
import { Fault, shopCreationInput } from "./domain.js";

const fields = ["name", "area", "contact", "phone", "location", "notes"] as const;
const headings = ["Customer Name", "Area", "Contact Person", "Phone Number", "Address", "Notes"];

export async function customerTemplate() {
  const { default: ExcelJS } = await import("exceljs");
  const sheet = new ExcelJS.Workbook().addWorksheet("Customers");
  sheet.addRow(headings).font = { bold: true };
  sheet.columns.forEach(column => { column.width = 24; column.numFmt = "@"; });
  return Buffer.from(await sheet.workbook.xlsx.writeBuffer());
}

export async function parseCustomerWorkbook(body: unknown) {
  const { workbook } = z.object({ workbook: z.string().min(1).max(700000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict().parse(body);
  const invalid = (message: string) => new Fault(422, "INVALID_WORKBOOK", message);
  const bytes = Buffer.from(workbook, "base64");
  // Bound the expanded content before handing the ZIP container to ExcelJS.
  const end = bytes.lastIndexOf(Buffer.from("504b0506", "hex"));
  if (end < 0 || end + 22 > bytes.length) throw invalid("Choose an Excel .xlsx workbook.");
  const entries = bytes.readUInt16LE(end + 10);
  let offset = bytes.readUInt32LE(end + 16), expanded = 0;
  if (entries > 128) throw invalid("Use the Customers template.");
  for (let entry = 0; entry < entries; entry++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50)
      throw invalid("Choose a valid Excel .xlsx workbook.");
    expanded += bytes.readUInt32LE(offset + 24);
    offset += 46 + bytes.readUInt16LE(offset + 28) + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  if (expanded > 4_000_000) throw invalid("The workbook is too large. Split it into smaller files.");
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  try { await book.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)); }
  catch { throw invalid("The Excel workbook could not be read."); }
  const sheet = book.getWorksheet("Customers");
  if (!sheet || headings.some((heading, i) => sheet.getRow(1).getCell(i + 1).text.trim() !== heading))
    throw invalid("Use the Customers template and keep its column headings.");
  if (sheet.rowCount > 1001) throw invalid("Import up to 1,000 customer rows at a time.");
  const rows: z.infer<typeof shopCreationInput>[] = [];
  const seen = new Set<string>();
  sheet.eachRow((row, number) => {
    if (number === 1) return;
    const values = fields.map((_, i) => {
      const cell = row.getCell(i + 1);
      if (cell.formula || (cell.value != null && !["string", "number"].includes(typeof cell.value)))
        throw invalid(`Row ${number}: use plain text or numbers.`);
      return cell.text.trim();
    });
    if (values.every(value => !value)) return;
    const result = shopCreationInput.safeParse(Object.fromEntries(fields.map((field, i) => [field, values[i]])));
    if (!result.success) throw invalid(`Row ${number}: check ${result.error.issues.map(issue => issue.path.join(".")).join(", ")}.`);
    const fingerprint = JSON.stringify(values.map(value => value.toLowerCase()));
    if (seen.has(fingerprint)) throw invalid(`Row ${number} duplicates an earlier row in this file.`);
    seen.add(fingerprint);
    rows.push(result.data);
  });
  if (!rows.length) throw invalid("Add at least one customer to the template.");
  return rows;
}
