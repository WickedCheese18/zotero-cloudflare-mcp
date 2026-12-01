/**
 * Minimal reader for legacy Office files (OLE2 / Compound File Binary: .doc, .xls), enough
 * to check them for the features that carry attacks:
 *  - VBA macros (a "_VBA_PROJECT" / "_VBA_PROJECT_CUR" / "VBA" / "Macros" storage);
 *  - Excel 4.0 (XLM) macro sheets (BOUNDSHEET records of type "macro" in the Workbook stream);
 *  - embedded file packages ("\x01Ole10Native") and Equation Editor objects ("Equation Native");
 *  - encryption (cannot be checked).
 * Also pulls out readable text for verification.
 */

export const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function isOle(b: Uint8Array): boolean {
  return b.length >= 512 && OLE_MAGIC.every((x, i) => b[i] === x);
}

export class OleError extends Error {}

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const END = 0xfffffffe;
const FREE = 0xffffffff;

export interface OleEntry {
  name: string;
  type: number; // 1 storage, 2 stream, 5 root
  start: number;
  size: number;
}

export interface OleFile {
  entries: OleEntry[];
  /** Read a stream's bytes (regular or mini-stream). */
  read(e: OleEntry): Uint8Array | null;
}

export function readOle(b: Uint8Array): OleFile {
  if (!isOle(b)) throw new OleError("not an OLE2 file");
  const sectorSize = 1 << u16(b, 30);
  if (sectorSize !== 512 && sectorSize !== 4096) throw new OleError("unsupported sector size");
  const sectorOffset = (s: number) => (s + 1) * sectorSize;
  const miniCutoff = u32(b, 56);

  // FAT sector list: 109 in the header, then the DIFAT chain.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const s = u32(b, 76 + i * 4);
    if (s !== FREE && s !== END) fatSectors.push(s);
  }
  let difat = u32(b, 68);
  for (let guard = 0; difat !== END && difat !== FREE && guard < 10000; guard++) {
    const off = sectorOffset(difat);
    if (off + sectorSize > b.length) throw new OleError("damaged DIFAT");
    for (let i = 0; i < sectorSize / 4 - 1; i++) {
      const s = u32(b, off + i * 4);
      if (s !== FREE && s !== END) fatSectors.push(s);
    }
    difat = u32(b, off + sectorSize - 4);
  }
  const fat: number[] = [];
  for (const s of fatSectors) {
    const off = sectorOffset(s);
    if (off + sectorSize > b.length) throw new OleError("damaged FAT");
    for (let i = 0; i < sectorSize / 4; i++) fat.push(u32(b, off + i * 4));
  }
  const chain = (start: number, maxBytes: number): Uint8Array => {
    const parts: Uint8Array[] = [];
    let total = 0;
    const seen = new Set<number>();
    for (let s = start; s !== END && s !== FREE; s = fat[s] ?? END) {
      if (seen.has(s) || s >= fat.length) throw new OleError("damaged sector chain");
      seen.add(s);
      const off = sectorOffset(s);
      if (off >= b.length) throw new OleError("sector beyond end of file");
      parts.push(b.subarray(off, Math.min(off + sectorSize, b.length)));
      total += sectorSize;
      if (total >= maxBytes) break;
    }
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out.subarray(0, Math.min(total, maxBytes));
  };

  const dir = chain(u32(b, 48), 64 * 1024 * 1024);
  const entries: OleEntry[] = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const type = dir[o + 66]!;
    if (type === 0) continue;
    const nameLen = Math.min(u16(dir, o + 64), 64);
    let name = "";
    for (let i = 0; i < nameLen - 2; i += 2) {
      const c = u16(dir, o + i);
      if (c === 0) break;
      name += String.fromCharCode(c);
    }
    entries.push({ name, type, start: u32(dir, o + 116), size: u32(dir, o + 120) });
  }
  // Streams smaller than the cutoff (usually 4096) live in the "mini stream": 64-byte
  // sectors inside the root entry's stream, chained through the mini FAT.
  const root = entries.find((e) => e.type === 5);
  const miniSectorSize = 1 << u16(b, 32);
  let miniStream: Uint8Array | null = null;
  let miniFat: number[] | null = null;
  const loadMini = () => {
    if (miniStream && miniFat) return;
    if (!root) throw new OleError("no root entry");
    miniStream = chain(root.start, root.size);
    const mfStart = u32(b, 60);
    const mfCount = u32(b, 64);
    const raw = mfCount ? chain(mfStart, mfCount * sectorSize) : new Uint8Array(0);
    miniFat = [];
    for (let i = 0; i + 4 <= raw.length; i += 4) miniFat.push(u32(raw, i));
  };
  const miniChain = (start: number, size: number): Uint8Array => {
    loadMini();
    const out = new Uint8Array(size);
    let o = 0;
    const seen = new Set<number>();
    for (let s = start; s !== END && s !== FREE && o < size; s = miniFat![s] ?? END) {
      if (seen.has(s)) throw new OleError("damaged mini sector chain");
      seen.add(s);
      const off = s * miniSectorSize;
      if (off >= miniStream!.length) throw new OleError("mini sector beyond the mini stream");
      const piece = miniStream!.subarray(off, Math.min(off + miniSectorSize, miniStream!.length, off + size - o));
      out.set(piece, o);
      o += piece.length;
    }
    return out.subarray(0, o);
  };
  return {
    entries,
    read(e) {
      if (e.type !== 2) return null;
      return e.size < miniCutoff ? miniChain(e.start, e.size) : chain(e.start, e.size);
    },
  };
}

export interface OleCheck {
  problem?: string;
  /** "could not be checked" problems are not safety findings. */
  uncheckable?: boolean;
  text: string;
}

/** Readable text from binary Office content: UTF-16LE and ASCII runs. */
export function binaryText(b: Uint8Array, max = 2_000_000): string {
  const out: string[] = [];
  let run = "";
  for (let i = 0; i + 1 < b.length && out.length < 200000; i += 2) {
    const c = u16(b, i);
    if (c >= 32 && c < 0xfffe && c !== 0x7f) run += String.fromCharCode(c);
    else {
      if (run.length >= 4) out.push(run);
      run = "";
    }
  }
  if (run.length >= 4) out.push(run);
  let ascii = "";
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c >= 32 && c < 127) ascii += String.fromCharCode(c);
    else {
      if (ascii.length >= 6) out.push(ascii);
      ascii = "";
    }
  }
  return out.join(" ").slice(0, max);
}

/** Excel 4.0 macro sheets: BOUNDSHEET (0x0085) records whose sheet type byte is 0x01. */
function hasXlmMacroSheet(wb: Uint8Array): boolean | "encrypted" {
  let p = 0;
  for (let guard = 0; p + 4 <= wb.length && guard < 1_000_000; guard++) {
    const type = u16(wb, p);
    const len = u16(wb, p + 2);
    if (type === 0x002f) return "encrypted"; // FILEPASS
    if (type === 0x0085 && len >= 6 && wb[p + 4 + 5] === 0x01) return true;
    if (type === 0x000a && p > 0) break; // EOF of the globals substream
    p += 4 + len;
  }
  return false;
}

export function checkLegacyOffice(b: Uint8Array, kind: "doc" | "xls"): OleCheck {
  let ole: OleFile;
  try {
    ole = readOle(b);
  } catch (err) {
    return { problem: `the file's internal structure could not be checked (${err instanceof Error ? err.message : "damaged"})`, uncheckable: true, text: "" };
  }
  const names = ole.entries.map((e) => e.name);
  const lower = names.map((n) => n.toLowerCase());
  if (lower.some((n) => n === "_vba_project" || n === "_vba_project_cur" || n === "vba" || n === "macros")) {
    return { problem: "the file contains macros (embedded VBA code)", text: "" };
  }
  if (names.some((n) => n === "\u0001Ole10Native")) return { problem: "the file contains an embedded file package (OLE package object)", text: "" };
  if (names.some((n) => n === "Equation Native")) return { problem: "the file contains an Equation Editor object, a known attack route", text: "" };
  if (lower.includes("encryptioninfo") || lower.includes("encryptedpackage")) return { problem: "the file is encrypted, so it cannot be checked", uncheckable: true, text: "" };

  if (kind === "xls") {
    const wbEntry = ole.entries.find((e) => e.type === 2 && (e.name === "Workbook" || e.name === "Book"));
    if (!wbEntry) return { problem: "no Workbook stream found; not a valid .xls", uncheckable: true, text: "" };
    const wb = ole.read(wbEntry);
    if (!wb) return { problem: "the workbook stream could not be read", uncheckable: true, text: "" };
    const xlm = hasXlmMacroSheet(wb);
    if (xlm === "encrypted") return { problem: "the workbook is encrypted, so it cannot be checked", uncheckable: true, text: "" };
    if (xlm) return { problem: "the workbook contains an Excel 4.0 macro sheet", text: "" };
    return { text: binaryText(wb) };
  }
  const word = ole.entries.find((e) => e.type === 2 && e.name === "WordDocument");
  if (!word) return { problem: "no WordDocument stream found; not a valid .doc", uncheckable: true, text: "" };
  const parts = ole.entries.filter((e) => e.type === 2 && (e.name === "WordDocument" || e.name === "1Table" || e.name === "0Table")).map((e) => ole.read(e));
  return { text: parts.map((p) => (p ? binaryText(p) : "")).join(" ") };
}
