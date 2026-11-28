export interface Creator {
  creatorType: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

export interface Tag {
  tag: string;
  type?: number;
}

export interface ItemData {
  key: string;
  version: number;
  itemType: string;
  title?: string;
  creators?: Creator[];
  date?: string;
  abstractNote?: string;
  publicationTitle?: string;
  DOI?: string;
  url?: string;
  tags?: Tag[];
  collections?: string[];
  relations?: Record<string, string | string[]>;
  dateAdded?: string;
  dateModified?: string;
  parentItem?: string;
  // attachments
  contentType?: string;
  filename?: string;
  linkMode?: "imported_file" | "imported_url" | "linked_file" | "linked_url" | "embedded_image";
  md5?: string | null;
  // notes
  note?: string;
  [field: string]: unknown;
}

export interface Item {
  key: string;
  version: number;
  meta?: { creatorSummary?: string; parsedDate?: string; numChildren?: number };
  data: ItemData;
}

export interface Collection {
  key: string;
  version: number;
  meta?: { numCollections?: number; numItems?: number };
  data: { key: string; name: string; parentCollection: string | false };
}

export interface TagEntry {
  tag: string;
  meta?: { type?: number; numItems?: number };
}

export interface FullTextResponse {
  content: string;
  indexedPages?: number;
  totalPages?: number;
  indexedChars?: number;
  totalChars?: number;
}
