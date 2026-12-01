import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { flag, type Env } from "./env.js";
import type { PipelineDeps } from "./pdf/fulltext.js";
import * as attach from "./tools/attach.js";
import * as fulltext from "./tools/fulltext.js";
import * as importTool from "./tools/import.js";
import * as upload from "./tools/upload.js";
import * as openaccess from "./tools/openaccess.js";
import { listIssues, listSafetyRefusals, logIssue } from "./files/setaside.js";
import { requestOrigin, signedInLogin } from "./request-context.js";
import * as read from "./tools/read.js";
import * as write from "./tools/write.js";
import { ZoteroClient } from "./zotero/client.js";
import { errorResult, json, text } from "./zotero/format.js";

export const VERSION = "0.1.0";

export function makeClient(env: Env): ZoteroClient {
  return new ZoteroClient({ apiKey: env.ZOTERO_API_KEY, libraryId: env.ZOTERO_LIBRARY_ID });
}

export function pipelineDeps(env: Env, zot: ZoteroClient): PipelineDeps {
  const mb = Number(env.MAX_PDF_MB ?? "30");
  return {
    zot,
    quarantine: env.UNVERIFIED_FILES,
    requestedBy: signedInLogin(),
    cache: env.CACHE,
    files: env.ZOTERO_FILES,
    ai: env.AI,
    maxBytes: (Number.isFinite(mb) && mb > 0 ? Math.min(mb, 100) : 30) * 1024 * 1024,
  };
}

type Result = ReturnType<typeof json> | { content: { type: "text"; text: string }[]; isError: true };

/**
 * Run a tool body; turn errors into a short message instead of a stack trace, and record
 * every error in the persistent issue log (except safety refusals, already in the safety log).
 */
async function safely(fn: () => Promise<Result>, log?: { bucket?: R2Bucket; tool: string; args: unknown }): Promise<Result> {
  try {
    return await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error";
    if (log && !(err as { safetyLogged?: boolean })?.safetyLogged) {
      const a = (log.args ?? {}) as Record<string, unknown>;
      await logIssue(log.bucket, {
        category: "tool-error",
        tool: log.tool,
        itemKey: typeof a.key === "string" ? a.key : undefined,
        url: typeof a.url === "string" ? a.url : undefined,
        reason: message,
        details: { args: JSON.stringify(log.args ?? {}).slice(0, 1000) },
        requestedBy: signedInLogin(),
      });
    }
    return errorResult(message);
  }
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export function createServer(env: Env): McpServer {
  const server = new McpServer({ name: "zotero-cloudflare-mcp", version: VERSION });
  // A missing secret should surface as a clear tool error, not break tools/list.
  let zot: ZoteroClient;
  let setupError: string | undefined;
  try {
    zot = makeClient(env);
  } catch (err) {
    setupError = err instanceof Error ? err.message : String(err);
    zot = undefined as unknown as ZoteroClient;
  }

  const tool = <S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    annotations: Record<string, boolean>,
    run: (args: z.infer<S>) => Promise<Result>,
  ) => {
    // The generic schema type is too wide for registerTool's overloads; the runtime contract is the same.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server.registerTool as any).call(server, name, { description, inputSchema: schema, annotations }, (args: unknown) =>
      setupError ? errorResult(`Server setup problem: ${setupError}`) : safely(() => run(args as z.infer<S>), { bucket: env.UNVERIFIED_FILES, tool: name, args }),
    );
  };

  tool(
    "search_items",
    "Search the Zotero library. Returns matching top-level items (key, type, title, creators, year, venue, DOI, tags, short abstract) with paging info. qmode=everything also searches indexed PDF full text. Citation keys are not searchable.",
    read.searchItemsSchema,
    READ_ONLY,
    async (a) => json(await read.searchItems(zot, a)),
  );
  tool(
    "get_item",
    "Get one item's full metadata plus its attachments (key, type, file name) and notes (preview, or full text with includeNotes). For a note key, returns the note text.",
    read.getItemSchema,
    READ_ONLY,
    async (a) => json(await read.getItem(zot, a)),
  );
  tool(
    "list_collections",
    "List collections with key, name, full path and item count.",
    read.listCollectionsSchema,
    READ_ONLY,
    async (a) => json(await read.listCollections(zot, a)),
  );
  tool(
    "get_collection_items",
    "List the top-level items in a collection (summaries, paged).",
    read.getCollectionItemsSchema,
    READ_ONLY,
    async (a) => json(await read.getCollectionItems(zot, a)),
  );
  tool(
    "list_tags",
    "List tags in the library with item counts, optionally filtered by text.",
    read.listTagsSchema,
    READ_ONLY,
    async (a) => json(await read.listTags(zot, a)),
  );
  tool(
    "get_recent_items",
    "List the most recently added (or modified) top-level items.",
    read.getRecentItemsSchema,
    READ_ONLY,
    async (a) => json(await read.getRecentItems(zot, a)),
  );
  tool(
    "get_library_stats",
    "Counts of items, attachments, notes, collections, tags and attachments with indexed full text.",
    read.getLibraryStatsSchema,
    READ_ONLY,
    async () => json(await read.getLibraryStats(zot)),
  );
  tool(
    "get_item_fulltext",
    "Read the text of an item's PDF (or other indexed attachment), by page range and in chunks. Returns a JSON header (pages, character range, nextOffset for the next chunk) followed by the text with page markers. Extracts unindexed PDFs on the fly and saves the text back to Zotero for search. Scanned PDFs without a text layer are reported, not OCR'd.",
    fulltext.getItemFulltextSchema,
    { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    async (a) => text(await fulltext.getItemFulltext(pipelineDeps(env, zot), a)),
  );

  tool(
    "list_safety_refusals",
    "List files refused for safety reasons (risky PDF features, macros, programs in archives, DDE, XML entities), newest first, from the permanent safety log. Returns when, the item, file or link, the detected type and the exact reason.",
    z.object({
      limit: z.number().int().min(1).max(200).default(50),
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only refusals on or after this date (YYYY-MM-DD)"),
    }),
    READ_ONLY,
    async (a) => json({ refusals: await listSafetyRefusals(env.UNVERIFIED_FILES, a) }),
  );
  tool(
    "list_logged_issues",
    "List every other recorded error or problem, newest first, from the permanent issue log (source=webdav for the WebDAV server's refused logins, blocked actions and errors): refused or set-aside uploads, failed links, open-access lookups with no usable PDF, DOIs that could not be imported, indexing failures and tool errors. Returns when, the category, the item/file/link and the reason.",
    z.object({
      limit: z.number().int().min(1).max(200).default(50),
      since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Only issues on or after this date (YYYY-MM-DD)"),
      category: z
        .enum(["upload-refused", "upload-set-aside", "upload-error", "upload-link", "tool-error", "import-problem", "open-access-not-found", "indexing-failed"])
        .optional(),
      source: z
        .enum(["mcp", "webdav"])
        .default("mcp")
        .describe("mcp = this server's issues; webdav = the WebDAV server's refused logins, blocked actions and errors"),
    }),
    READ_ONLY,
    async (a) => json({ issues: await listIssues(env.UNVERIFIED_FILES, a) }),
  );

  if (flag(env.ENABLE_WRITES)) {
    tool(
      "attach_open_access_pdf",
      "Find and attach an open-access PDF for an item, trying in order: a given URL, PMC's open-access dataset, Europe PMC, Unpaywall (if configured), OpenAlex, Semantic Scholar. Each candidate gets the same checks as attach_pdf_from_url. Returns the attachment, or every attempt with its outcome (including HTTP status on refusals).",
      openaccess.attachOpenAccessSchema,
      { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      async (a) => json(await openaccess.attachOpenAccessPdf(pipelineDeps(env, zot), a, { unpaywallEmail: (env.UNPAYWALL_EMAIL ?? "").trim() || undefined })),
    );
    tool(
      "create_upload_links",
      "Get single-use upload links (1 hour) for up to 50 files, each tied to a Zotero item: full texts (PDF, JATS XML, HTML) or supplements (PDF, XML, HTML, CSV, XLSX, DOCX, PPTX, DOC, XLS, ZIP, PNG, JPEG, TIFF). Send each file with `curl --fail-with-body -T <file> <url>`; the file never passes through the conversation. Each upload is safety-checked and verified against its item before it is attached; unsafe files are refused (and logged), unverifiable ones are set aside for review. Needs each file's size and SHA-256.",
      upload.createUploadLinksSchema,
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async (a) => json(await upload.createUploadLinks(zot, env, a, { origin: requestOrigin() || (env.MCP_RESOURCE ?? "").replace(/\/mcp$/, ""), requestedBy: signedInLogin() })),
    );
    tool(
      "create_upload_manifest_link",
      `For bulk uploads from a script: get one single-use address (1 hour) that turns a manifest file of up to ${upload.MANIFEST_MAX_FILES} files into upload links, so no per-file details go through the conversation. The script sends the manifest (CSV with header key,filename,size,sha256,kind, or JSON) with \`curl --fail-with-body -T manifest.csv <url>\` and gets back JSON with one upload link (or error) per row; each file then goes to its link exactly as with create_upload_links, with the same checks, verification and logging.`,
      z.object({}),
      { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async () => json(await upload.createManifestLink(env, { origin: requestOrigin() || (env.MCP_RESOURCE ?? "").replace(/\/mcp$/, ""), requestedBy: signedInLogin() })),
    );
    const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
    tool(
      "save_item",
      "Create a new Zotero item from metadata. Returns the new item key.",
      write.saveItemSchema,
      WRITE,
      async (a) => json(await write.saveItem(zot, a)),
    );
    tool(
      "import_by_doi",
      "Create Zotero items from DOIs or PubMed IDs, up to 20 per call (batch them), with full metadata looked up from doi.org (Crossref/DataCite) or PubMed. Skips identifiers already in the library (checked by DOI/PMID field and extra) and returns the existing key instead; reports any metadata Zotero has no field for. Optional collections and tags. Returns each identifier's outcome and new item key.",
      importTool.importByDoiSchema,
      { ...WRITE, openWorldHint: true },
      async (a) => json(await importTool.importByDoi(zot, a, { cache: env.CACHE, issues: env.UNVERIFIED_FILES, requestedBy: signedInLogin() })),
    );
    tool(
      "create_note",
      "Create a note, attached to an item or standalone. Returns the note key.",
      write.createNoteSchema,
      WRITE,
      async (a) => json(await write.createNote(zot, a)),
    );
    tool(
      "update_item",
      "Add/remove tags, add/remove collections, and edit fields of an item. Never replaces the whole tag or collection list. Fails safely if the item changed meanwhile. Returns the resulting tags and collections.",
      write.updateItemSchema,
      { ...WRITE, idempotentHint: true },
      async (a) => json(await write.updateItem(zot, a)),
    );
    tool(
      "attach_pdf_from_url",
      "Download a PDF from an https link and attach it to an existing item. Automatically refuses, with the specific reason, files that aren't PDFs, are over the size cap, contain risky features (JavaScript, launch actions, embedded files, rich media, XFA forms) or don't match the item (DOI, or title words plus first author). Stores the file in the WebDAV bucket if configured, else Zotero Storage, and indexes its text.",
      attach.attachPdfSchema,
      { ...WRITE, openWorldHint: true },
      async (a) => json(await attach.attachPdfFromUrl(pipelineDeps(env, zot), a)),
    );
  }

  return server;
}
