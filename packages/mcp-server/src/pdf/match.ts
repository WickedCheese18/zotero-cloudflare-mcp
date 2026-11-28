/**
 * Does a PDF's opening text match the Zotero item it is being attached to?
 * Strong signal: the item's DOI appears. Otherwise: most of the title's words plus the
 * first author's surname. Deliberately conservative; a refusal says what didn't match.
 */
import type { ItemData } from "../zotero/types.js";

const STOPWORDS = new Set(
  "the a an and or of in on for to with by from at as is are be its into via using towards toward between over under about than this that their".split(" "),
);

export function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[‐-―]/g, "-")
    .replace(/([a-z])-\s*\n\s*([a-z])/g, "$1$2")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function titleWords(title: string): string[] {
  return [...new Set(normalize(title).split(" ").filter((w) => w.length >= 3 && !STOPWORDS.has(w)))];
}

export interface MatchResult {
  ok: boolean;
  matchedBy?: "doi" | "title-and-author" | "title";
  /** Fraction of significant title words found. */
  titleScore: number;
  authorFound: boolean | null;
  reason?: string;
}

export const TITLE_THRESHOLD = 0.8;

export function matchReference(openingText: string, item: ItemData): MatchResult {
  const compact = openingText.toLowerCase().replace(/\s+/g, "");
  const doi = (item.DOI ?? "").trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
  const text = normalize(openingText);
  const words = new Set(text.split(" "));

  const tw = titleWords(item.title ?? "");
  const titleScore = tw.length ? tw.filter((w) => words.has(w)).length / tw.length : 0;

  const first = item.creators?.find((c) => c.lastName || c.name);
  const surname = first ? normalize(first.lastName ?? first.name ?? "") : "";
  const authorFound = surname ? surname.split(" ").every((part) => words.has(part)) : null;

  if (doi && compact.includes(doi.replace(/\s+/g, ""))) {
    return { ok: true, matchedBy: "doi", titleScore, authorFound };
  }
  if (!text) {
    return { ok: false, titleScore, authorFound, reason: "the PDF has no readable text (it may be a scan), so it can't be checked against the reference" };
  }
  if (!tw.length) {
    return { ok: false, titleScore, authorFound, reason: "the Zotero item has no title or DOI to check the PDF against" };
  }
  if (titleScore >= TITLE_THRESHOLD && authorFound) {
    return { ok: true, matchedBy: "title-and-author", titleScore, authorFound };
  }
  // Items without creators (e.g. reports by an organisation stored without authors): require a near-exact title.
  if (authorFound === null && titleScore >= 0.95 && tw.length >= 4) {
    return { ok: true, matchedBy: "title", titleScore, authorFound };
  }
  const problems: string[] = [];
  if (titleScore < TITLE_THRESHOLD) problems.push(`only ${Math.round(titleScore * 100)}% of the title's words appear on its first pages`);
  if (authorFound === false) problems.push(`the first author's surname ("${first?.lastName ?? first?.name}") does not appear on its first pages`);
  if (authorFound === null) problems.push("the item has no authors and the title match is not exact enough");
  if (doi) problems.push("the item's DOI does not appear either");
  return { ok: false, titleScore, authorFound, reason: `it doesn't appear to be this reference: ${problems.join("; ")}` };
}
