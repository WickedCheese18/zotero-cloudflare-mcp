/**
 * Identify an uploaded file by its content (not its name alone) and apply the safety
 * rules agreed with the owner:
 *  - allowed: PDF, XML (JATS), HTML, CSV, XLSX, DOCX, ZIP;
 *  - refused: macro-enabled Office files, Office files with embedded programs, ActiveX or
 *    DDE fields; ZIPs containing programs, scripts or nested archives; XML with entity
 *    declarations; PDFs with risky features (see pdf/safety.ts);
 *  - HTML is stored with scripts, frames, plugins and event handlers removed.
 * Like the PDF check, this is a feature filter, not an antivirus.
 */
import { decodeEntities } from "../zotero/identifiers.js";
import { isZip, listZip, readEntry, ZipError, type ZipEntry } from "./zip.js";

export type FileKind = "pdf" | "xml" | "html" | "csv" | "xlsx" | "docx" | "zip";

export const CONTENT_TYPES: Record<FileKind, string> = {
  pdf: "application/pdf",
  xml: "application/xml",
  html: "text/html",
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  zip: "application/zip",
};

export class Refused extends Error {}

export interface Inspected {
  kind: FileKind;
  contentType: string;
  /** The bytes to store (sanitized for HTML). */
  bytes: Uint8Array;
  /** Plain text for verification and full-text indexing (may be partial). */
  text: string;
  /** Things noted during inspection, e.g. "removed 3 scripts". */
  notes: string[];
}

const ext = (name: string) => name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";

const PROGRAM_EXTENSIONS = new Set(
  "exe dll com bat cmd scr pif msi msp js jse vbs vbe wsf wsh ps1 psm1 sh bash zsh app jar class apk dmg pkg iso img lnk hta cpl reg inf scf url docm dotm xlsm xltm xlsb xlam pptm potm ppsm sldm".split(" "),
);
const ARCHIVE_EXTENSIONS = new Set("zip 7z rar tar gz tgz bz2 xz cab arj lzh".split(" "));

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function looksText(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return false;
  return true;
}

export function detectKind(bytes: Uint8Array, filename: string): FileKind {
  const e = ext(filename);
  const head = decodeUtf8(bytes.subarray(0, 2048)).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  if (decodeUtf8(bytes.subarray(0, 1024)).includes("%PDF-")) return "pdf";
  if (isZip(bytes)) {
    let names: string[];
    try {
      names = listZip(bytes).map((x) => x.name);
    } catch (err) {
      throw new Refused(err instanceof Error ? `damaged archive: ${err.message}` : "damaged archive");
    }
    if (names.includes("[Content_Types].xml")) {
      if (names.some((n) => n.startsWith("xl/"))) return "xlsx";
      if (names.some((n) => n.startsWith("word/"))) return "docx";
      throw new Refused("this Office file type is not accepted (only .xlsx and .docx)");
    }
    return "zip";
  }
  if (!looksText(bytes)) throw new Refused(`file type not accepted (.${e || "unknown"}); allowed: PDF, XML, HTML, CSV, XLSX, DOCX, ZIP`);
  if (head.startsWith("<!doctype html") || head.startsWith("<html") || (e === "html" || e === "htm")) return "html";
  if (head.startsWith("<?xml") || head.startsWith("<article") || head.startsWith("<!doctype article") || e === "xml" || e === "nxml") return "xml";
  if (e === "csv" || e === "tsv" || e === "txt") {
    if (e !== "csv") throw new Refused(`.${e} files are not on the accepted list (PDF, XML, HTML, CSV, XLSX, DOCX, ZIP)`);
    return "csv";
  }
  throw new Refused(`file type not accepted (.${e || "unknown"}); allowed: PDF, XML, HTML, CSV, XLSX, DOCX, ZIP`);
}

/** Text content of XML/HTML: tags removed, entities decoded. */
export function markupText(s: string): string {
  return decodeEntities(
    s
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- per-type checks ----------

function inspectXml(bytes: Uint8Array): Inspected {
  const s = decodeUtf8(bytes);
  if (/<!ENTITY/i.test(s)) throw new Refused("the XML declares entities (<!ENTITY>), which can be used for attacks on XML readers");
  if (!/<article[\s>]/i.test(s)) throw new Refused("the XML is not a JATS article (no <article> element)");
  return { kind: "xml", contentType: CONTENT_TYPES.xml, bytes, text: markupText(s), notes: [] };
}

export function sanitizeHtml(html: string): { html: string; removed: number } {
  let removed = 0;
  const count = (re: RegExp, s: string, rep = "") =>
    s.replace(re, () => {
      removed++;
      return rep;
    });
  let out = html;
  out = count(/<script\b[\s\S]*?<\/script\s*>/gi, out);
  out = count(/<script\b[^>]*\/?>/gi, out);
  out = count(/<(iframe|frame|frameset|object|embed|applet|portal)\b[\s\S]*?<\/\1\s*>/gi, out);
  out = count(/<(iframe|frame|object|embed|applet|portal|base)\b[^>]*\/?>/gi, out);
  out = count(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, out);
  out = count(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, out);
  out = out.replace(/(href|src|action|formaction|xlink:href)\s*=\s*(["'])\s*(javascript|vbscript|data:text\/html)[^"']*\2/gi, (_m, attr: string) => {
    removed++;
    return `${attr}="#"`;
  });
  return { html: out, removed };
}

function inspectHtml(bytes: Uint8Array): Inspected {
  const { html, removed } = sanitizeHtml(decodeUtf8(bytes));
  return {
    kind: "html",
    contentType: CONTENT_TYPES.html,
    bytes: new TextEncoder().encode(html),
    text: markupText(html),
    notes: removed ? [`removed ${removed} script/frame/event-handler element(s)`] : [],
  };
}

function inspectCsv(bytes: Uint8Array): Inspected {
  const s = decodeUtf8(bytes);
  // Spreadsheet formula injection that runs commands when opened in Excel (DDE).
  const dde = s.split(/\r?\n/).some((line) => line.split(/[,;\t]/).some((cell) => /^\s*["']?[=+\-@].*(cmd|powershell|mshta|rundll|dde|\|)/i.test(cell)));
  if (dde) throw new Refused("the CSV contains formulas that can run commands when opened in Excel (DDE)");
  return { kind: "csv", contentType: CONTENT_TYPES.csv, bytes, text: s, notes: [] };
}

function inspectOffice(bytes: Uint8Array, kind: "xlsx" | "docx", filename: string): Inspected {
  const e = ext(filename);
  if (e && !["xlsx", "docx"].includes(e)) throw new Refused(`a .${e} file must be a plain .xlsx or .docx`);
  let entries: ZipEntry[];
  try {
    entries = listZip(bytes);
  } catch (err) {
    throw new Refused(err instanceof Error ? `damaged Office file: ${err.message}` : "damaged Office file");
  }
  const names = entries.map((x) => x.name.toLowerCase());
  if (names.some((n) => n.endsWith("vbaproject.bin") || n.endsWith("vbadata.xml"))) throw new Refused("the file contains macros (embedded VBA code)");
  if (names.some((n) => n.includes("/activex/"))) throw new Refused("the file contains ActiveX controls");
  if (names.some((n) => /\/embeddings\/.*\.(bin|exe|dll|js|vbs|ps1|bat|cmd)$/.test(n))) throw new Refused("the file contains embedded program objects (OLE)");
  const ct = entries.find((x) => x.name === "[Content_Types].xml");
  const types = ct ? decodeUtf8(readEntry(bytes, ct)) : "";
  if (/macroEnabled/i.test(types)) throw new Refused("the file is a macro-enabled Office document");
  const textParts = kind === "docx" ? ["word/document.xml"] : ["xl/sharedstrings.xml"];
  let text = "";
  for (const e of entries) {
    if (!textParts.includes(e.name.toLowerCase()) && !(kind === "docx" && /^word\/(header|footer)\d*\.xml$/i.test(e.name))) continue;
    const xml = decodeUtf8(readEntry(bytes, e));
    if (/\bDDE(AUTO)?\b/.test(xml) && /<w:instrText|<w:fldSimple/.test(xml)) throw new Refused("the document contains DDE fields that can run commands");
    text += " " + markupText(xml);
  }
  if (kind === "xlsx") {
    for (const e of entries.filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(x.name)).slice(0, 50)) {
      const xml = decodeUtf8(readEntry(bytes, e));
      if (/<f>[^<]*(cmd|powershell|mshta|rundll)[^<]*\|/i.test(xml)) throw new Refused("the spreadsheet contains formulas that can run commands (DDE)");
    }
  }
  return { kind, contentType: CONTENT_TYPES[kind], bytes, text: text.trim(), notes: [] };
}

function inspectZip(bytes: Uint8Array): Inspected {
  let entries: ZipEntry[];
  try {
    entries = listZip(bytes);
  } catch (err) {
    throw new Refused(err instanceof Error ? `damaged ZIP: ${err.message}` : "damaged ZIP");
  }
  const files = entries.filter((x) => !x.name.endsWith("/"));
  for (const x of files) {
    const e = ext(x.name);
    if (x.encrypted) throw new Refused(`the ZIP contains an encrypted file (${x.name}), which cannot be checked`);
    if (PROGRAM_EXTENSIONS.has(e)) throw new Refused(`the ZIP contains a program or macro file (${x.name})`);
    if (ARCHIVE_EXTENSIONS.has(e)) throw new Refused(`the ZIP contains another archive (${x.name}), which cannot be checked`);
    if (x.name.includes("..") || x.name.startsWith("/")) throw new Refused(`the ZIP contains an unsafe path (${x.name})`);
  }
  const total = files.reduce((n, x) => n + x.uncompressedSize, 0);
  if (total > 1024 * 1024 * 1024 || (bytes.length > 0 && total / bytes.length > 200)) throw new Refused("the ZIP expands to an implausible size (possible zip bomb)");
  // Office files inside a ZIP get the Office checks too.
  for (const x of files) {
    const e = ext(x.name);
    if (e === "xlsx" || e === "docx") {
      try {
        inspectOffice(readEntry(bytes, x, 64 * 1024 * 1024), e, x.name);
      } catch (err) {
        if (err instanceof Refused) throw new Refused(`${x.name} inside the ZIP: ${err.message}`);
        if (err instanceof ZipError) throw new Refused(`${x.name} inside the ZIP could not be checked: ${err.message}`);
        throw err;
      }
    }
  }
  return { kind: "zip", contentType: CONTENT_TYPES.zip, bytes, text: files.map((x) => x.name).join(" "), notes: [] };
}

/**
 * Type-specific inspection. PDFs are only typed here; their safety scan and text
 * extraction happen in the upload pipeline (pdf/safety.ts + unpdf).
 */
export function inspect(bytes: Uint8Array, filename: string): Inspected {
  const kind = detectKind(bytes, filename);
  switch (kind) {
    case "pdf":
      return { kind, contentType: CONTENT_TYPES.pdf, bytes, text: "", notes: [] };
    case "xml":
      return inspectXml(bytes);
    case "html":
      return inspectHtml(bytes);
    case "csv":
      return inspectCsv(bytes);
    case "xlsx":
    case "docx":
      return inspectOffice(bytes, kind, filename);
    case "zip":
      return inspectZip(bytes);
  }
}
