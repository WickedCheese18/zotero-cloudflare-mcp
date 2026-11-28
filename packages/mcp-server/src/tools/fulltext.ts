import { z } from "zod";
import { getFullText, resolveAttachment, sliceText, type PipelineDeps } from "../pdf/fulltext.js";

export const getItemFulltextSchema = z.object({
  key: z
    .string()
    .regex(/^[A-Z0-9]{8}$/)
    .describe("Item key or attachment key. For an item, its first PDF attachment is used"),
  pages: z.string().optional().describe('Page range, e.g. "3", "3-7", "10-". Omit for the whole document'),
  offset: z.number().int().min(0).default(0).describe("Character offset into the selected text (for paging)"),
  maxChars: z.number().int().min(1000).max(100_000).default(20_000).describe("Max characters to return"),
});

export async function getItemFulltext(deps: PipelineDeps, args: z.infer<typeof getItemFulltextSchema>) {
  const { attachment, others } = await resolveAttachment(deps.zot, args.key);
  const ft = await getFullText(deps, attachment, { preferPages: !!args.pages });
  const slice = sliceText(ft, { pages: args.pages, offset: args.offset, maxChars: args.maxChars });
  const header: Record<string, unknown> = {
    attachmentKey: attachment.key,
    title: attachment.title,
    totalPages: ft.pagesKnown ? ft.pages.length : ft.totalPages,
    pageRange: slice.pageRange ? `${slice.pageRange[0]}-${slice.pageRange[1]}` : undefined,
    pageBoundariesKnown: ft.pagesKnown,
    chars: `${slice.offset}-${slice.offset + slice.returnedChars} of ${slice.totalChars}`,
    nextOffset: slice.nextOffset,
    source: ft.source,
    savedTo: ft.writeBack,
    otherAttachments: others.length ? others.map((o) => ({ key: o.key, title: o.title, contentType: o.contentType })) : undefined,
  };
  return `${JSON.stringify(header)}\n\n${slice.text}`;
}
