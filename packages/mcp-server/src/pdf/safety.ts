/**
 * Refuse PDFs that contain features used by malicious PDFs: JavaScript, launch actions,
 * embedded files, Flash/rich media, XFA forms, data submission/import, links that open
 * other files. This is a feature filter, not an antivirus: it cannot detect exploits of
 * bugs in PDF readers (e.g. malformed fonts or images).
 *
 * Two layers:
 *  1. A raw scan of the file structure, including compressed object streams, with PDF
 *     name obfuscation (#xx escapes) undone. Stream contents are skipped (compressed
 *     bytes would give false matches) except object streams, which hold dictionaries.
 *  2. PDF.js's own view of the document (works for encrypted PDFs too).
 */
import { Inflate, Unzlib } from "fflate";

export interface Risk {
  feature: string;
  /** Plain-language reason shown to the user. */
  reason: string;
}

/** PDF names that indicate risky features, with the reason we give. */
const RISKY_NAMES: Record<string, Risk> = {
  JavaScript: { feature: "javascript", reason: "it contains JavaScript code" },
  JS: { feature: "javascript", reason: "it contains JavaScript code" },
  Launch: { feature: "launch", reason: "it contains a 'Launch' action that can open programs or files on your computer" },
  EmbeddedFile: { feature: "embedded-file", reason: "it has files embedded inside it" },
  EmbeddedFiles: { feature: "embedded-file", reason: "it has files embedded inside it" },
  RichMedia: { feature: "rich-media", reason: "it contains Flash or other rich media" },
  XFA: { feature: "xfa", reason: "it contains an XFA form, a scriptable form type" },
  SubmitForm: { feature: "submit-form", reason: "it contains a form action that sends data to a website" },
  ImportData: { feature: "import-data", reason: "it contains an action that imports data from another file" },
  GoToR: { feature: "remote-goto", reason: "it contains links that open other files on your computer" },
  GoToE: { feature: "embedded-goto", reason: "it contains links into embedded documents" },
};

/** Cap on decompressed object-stream data, against decompression bombs. */
const MAX_INFLATED = 32 * 1024 * 1024;

export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

/** Undo #xx hex escapes in a PDF name, e.g. "J#61vaScript" -> "JavaScript". */
export function decodeName(raw: string): string {
  return raw.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** Find risky names in PDF syntax text (dictionaries, not stream data). */
export function scanNames(text: string, found: Map<string, Risk>): void {
  const re = /\/([^\s/[\]<>(){}%]+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const risk = RISKY_NAMES[decodeName(m[1]!)];
    if (risk && !found.has(risk.feature)) found.set(risk.feature, risk);
  }
}

function inflateCapped(data: Uint8Array, zlib: boolean): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onData = (chunk: Uint8Array) => {
    total += chunk.length;
    if (total > MAX_INFLATED) throw new Error("too large");
    chunks.push(chunk);
  };
  const s = zlib ? new Unzlib(onData) : new Inflate(onData);
  s.push(data, true);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function inflate(data: Uint8Array): Uint8Array {
  try {
    return inflateCapped(data, true);
  } catch (err) {
    if (err instanceof Error && err.message === "too large") throw err;
    return inflateCapped(data, false); // some writers omit the zlib header
  }
}

/** Layer 1: raw structure scan. */
export function rawScan(bytes: Uint8Array): Risk[] {
  const found = new Map<string, Risk>();
  const text = latin1(bytes);
  // "endstream" contains "stream": the lookbehind keeps us from starting a stream there,
  // which would swallow the next object's dictionary.
  const outsideStreams = text.replace(/(?<!end)stream\r?\n[\s\S]*?endstream/g, " ");
  const encrypted = /\/Encrypt\b/.test(outsideStreams);

  // Dictionaries outside streams.
  scanNames(outsideStreams, found);

  // Object streams (PDF 1.5+) hold dictionaries in compressed form.
  const streamRe = /(?<!end)stream\r?\n/g;
  for (let m = streamRe.exec(text); m; m = streamRe.exec(text)) {
    const dictStart = text.lastIndexOf(" obj", m.index);
    if (dictStart < 0 || m.index - dictStart > 4000) continue;
    const dict = text.slice(dictStart, m.index).replace(/\s+/g, " ");
    if (!/\/Type ?\/ObjStm\b/.test(dict)) continue;
    const dataStart = m.index + m[0].length;
    const end = text.indexOf("endstream", dataStart);
    if (end < 0) continue;
    streamRe.lastIndex = end + "endstream".length;
    if (encrypted) continue; // encrypted contents: covered by the PDF.js layer
    const isFlate = /\/(FlateDecode|Fl)\b/.test(dict);
    const otherFilter = /\/Filter/.test(dict) && !isFlate;
    if (otherFilter) {
      found.set("uninspectable", { feature: "uninspectable", reason: "part of its structure uses a compression type this server cannot inspect" });
      continue;
    }
    // Prefer the declared /Length (a direct number); trimming line ends could cut real data.
    // A direct number only: "/Length 1234 0 R" is a reference to another object, not 123.
    const declared = dict.match(/\/Length\s+(\d+)(?!\d)(?!\s+\d+\s+R)/);
    let data = bytes.subarray(dataStart, end);
    if (declared && Number(declared[1]) <= data.length) data = data.subarray(0, Number(declared[1]));
    else if (data[data.length - 1] === 0x0a) data = data.subarray(0, data[data.length - 2] === 0x0d ? -2 : -1);
    try {
      scanNames(latin1(isFlate ? inflate(data) : data), found);
    } catch {
      found.set("uninspectable", { feature: "uninspectable", reason: "part of its structure is damaged or too large to inspect" });
    }
  }
  return [...found.values()];
}

/** The subset of PDF.js's document API we use (loosely typed to avoid depending on internals). */
export interface PdfDocLike {
  numPages: number;
  getJSActions(): Promise<Map<unknown, unknown> | Record<string, unknown> | null>;
  hasJSActions(): Promise<boolean>;
  getAttachments(): Promise<Map<unknown, unknown> | Record<string, unknown> | null>;
  getMetadata(): Promise<{ info?: Record<string, unknown> }>;
  getPage(n: number): Promise<{ getAnnotations(): Promise<Array<Record<string, unknown>>> }>;
}

const PROGRAM_EXT = /\.(exe|bat|cmd|msi|scr|vbs|vbe|jse?|wsf|ps1|sh|app|jar|lnk|hta|dll|cpl|reg)([?#].*)?$/i;

export function isLocalOrProgramTarget(target: string): boolean {
  const t = target.trim();
  if (/^file:/i.test(t) || /^[a-z]:[\\/]/i.test(t) || t.startsWith("\\\\")) return true;
  if (/^(https?|mailto|ftp|doi):/i.test(t) || t.startsWith("#")) return false;
  return PROGRAM_EXT.test(t);
}

const size = (v: Map<unknown, unknown> | Record<string, unknown> | null | undefined) =>
  !v ? 0 : v instanceof Map ? v.size : Object.keys(v).length;

/** Layer 2: what PDF.js sees (decrypts lightly protected PDFs). */
export async function pdfjsScan(doc: PdfDocLike): Promise<Risk[]> {
  const found = new Map<string, Risk>();
  const add = (name: keyof typeof RISKY_NAMES) => {
    const r = RISKY_NAMES[name]!;
    if (!found.has(r.feature)) found.set(r.feature, r);
  };
  if (size(await doc.getJSActions().catch(() => null)) > 0 || (await doc.hasJSActions().catch(() => false))) add("JavaScript");
  if (size(await doc.getAttachments().catch(() => null)) > 0) add("EmbeddedFile");
  const info: Record<string, unknown> = (await doc.getMetadata().catch(() => ({ info: {} }))).info ?? {};
  if (info.IsXFAPresent) add("XFA");
  for (let p = 1; p <= doc.numPages; p++) {
    const annots = await (await doc.getPage(p)).getAnnotations().catch(() => []);
    for (const a of annots) {
      const subtype = String(a.subtype ?? "");
      if (a.actions && size(a.actions as Record<string, unknown>) > 0) add("JavaScript");
      if (a.attachment || subtype === "FileAttachment") add("EmbeddedFile");
      if (subtype === "RichMedia" || subtype === "Screen" || subtype === "Movie") add("RichMedia");
      // PDF.js reports web links without a scheme ("example.com") the same way as links to
      // local files, so only flag targets that clearly point at a file or program.
      const unsafe = typeof a.unsafeUrl === "string" ? a.unsafeUrl : "";
      if (unsafe && isLocalOrProgramTarget(unsafe)) add("GoToR");
    }
  }
  return [...found.values()];
}

export function describeRisks(risks: Risk[]): string {
  const reasons = [...new Set(risks.map((r) => r.reason))];
  return `Refused: this PDF was not attached because ${reasons.join("; and ")}. Normal papers don't contain this. If you trust the file, attach it yourself in Zotero.`;
}
