// Verbatim — grounded retrieval over the synthetic demo corpus.
// No real client data: every document is a fictional sample in src/data/.
// Retrieval is a transparent keyword/TF scorer so every answer can cite
// the exact document + section it came from.

import fs from "fs";
import path from "path";

export interface Citation {
  docId: string;
  docTitle: string;
  section: string;
  excerpt: string;
}

export interface DocChunk {
  docId: string;
  docTitle: string;
  section: string;
  text: string;
}

const DATA_DIR = path.join(process.cwd(), "src", "data");

export const DOCS: Record<string, { title: string; file: string }> = {
  "CNT-104": { title: "Vendor Services Agreement CNT-104", file: "contract-cnt-104.md" },
  "INV-4821": { title: "Tax Invoice INV-4821", file: "invoice-inv-4821.md" },
  "INV-4819": { title: "Tax Invoice INV-4819", file: "invoice-inv-4819.md" },
  "POL-VP-01": { title: "Vendor Payment Policy POL-VP-01", file: "policy-vendor-payments.md" },
  "POL-AUD-02": { title: "Partial Audit Check Procedure POL-AUD-02", file: "policy-partial-audit.md" },
};

function readDoc(id: string): string {
  const meta = DOCS[id];
  if (!meta) return "";
  try {
    return fs.readFileSync(path.join(DATA_DIR, meta.file), "utf8");
  } catch {
    return "";
  }
}

export function getDoc(id: string): { id: string; title: string; text: string } {
  return { id, title: DOCS[id]?.title ?? id, text: readDoc(id) };
}

/** Split a doc into section chunks (## headings) for citable retrieval. */
export function chunkDoc(id: string): DocChunk[] {
  const { title, text } = getDoc(id);
  const chunks: DocChunk[] = [];
  const parts = text.split(/^##\s+/m);
  // parts[0] is the header/meta block
  if (parts[0].trim()) {
    chunks.push({ docId: id, docTitle: title, section: "Header", text: parts[0].trim() });
  }
  for (let i = 1; i < parts.length; i++) {
    const [heading, ...rest] = parts[i].split("\n");
    chunks.push({
      docId: id,
      docTitle: title,
      section: heading.trim(),
      text: rest.join("\n").trim(),
    });
  }
  return chunks;
}

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9₹.,\-\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2);
}

const STOP = new Set([
  "the", "and", "for", "with", "from", "that", "this", "are", "was", "has",
  "have", "not", "per", "any", "its", "into", "your", "you", "can", "will",
]);

/** Score chunks against a query. Returns top chunks with citation metadata. */
export function retrieve(query: string, docIds: string[], topK = 4): Citation[] {
  const queryTerms = tokenize(query).filter((t) => !STOP.has(t));
  const allChunks = docIds.flatMap((id) => chunkDoc(id));
  const scored = allChunks.map((c) => {
    const text = `${c.docTitle} ${c.section} ${c.text}`;
    const terms = tokenize(text);
    const freq = new Map<string, number>();
    for (const t of terms) freq.set(t, (freq.get(t) ?? 0) + 1);
    let score = 0;
    for (const q of queryTerms) {
      // exact term match + substring match for IDs like inv-4821 / cnt-104
      const f = freq.get(q) ?? 0;
      if (f > 0) score += f;
      if (text.toLowerCase().includes(q)) score += 0.5;
    }
    // Doc-ID mentions are strong signals
    for (const id of docIds) {
      if (query.toLowerCase().includes(id.toLowerCase())) score += 3;
    }
    return { chunk: c, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((s) => ({
      docId: s.chunk.docId,
      docTitle: s.chunk.docTitle,
      section: s.chunk.section,
      excerpt: s.chunk.text.replace(/\n+/g, " ").slice(0, 220),
    }));
}

/** Citation pinned to a named section (exact "## " heading text) of a doc.
 *  The excerpt is the line containing `needle` when given, else the section start.
 *  Returns undefined if the section does not exist, so callers can fall back. */
export function cite(docId: string, section: string, needle?: string): Citation | undefined {
  const chunk = chunkDoc(docId).find((c) => c.section === section);
  if (!chunk) return undefined;
  const line = needle ? chunk.text.split("\n").find((l) => l.includes(needle)) : undefined;
  return {
    docId,
    docTitle: chunk.docTitle,
    section,
    excerpt: (line ?? chunk.text).replace(/^[-*]\s*/, "").replace(/\n+/g, " ").slice(0, 220),
  };
}

/** Parse a markdown rate-card table into { service -> rate }. */
export function parseRateCard(contractText: string): Map<string, number> {
  const rates = new Map<string, number>();
  for (const line of contractText.split("\n")) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*₹([\d,]+)/);
    // Skip the table header row itself; service names legitimately
    // contain the word "service" (e.g. "Daily cleaning services").
    if (m && m[1].trim().toLowerCase() !== "service") {
      rates.set(m[1].trim().toLowerCase(), parseInt(m[2].replace(/,/g, ""), 10));
    }
  }
  return rates;
}

export interface InvoiceLine {
  n: number;
  description: string;
  qty: string;
  rate: number;
  amount: number;
}

/** Parse the line-items table of an invoice doc. */
export function parseInvoiceLines(invoiceText: string): InvoiceLine[] {
  const lines: InvoiceLine[] = [];
  for (const line of invoiceText.split("\n")) {
    const m = line.match(/^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*₹([\d,]+)[^|]*\|\s*₹([\d,]+)/);
    if (m) {
      lines.push({
        n: parseInt(m[1], 10),
        description: m[2].trim(),
        qty: m[3].trim(),
        rate: parseInt(m[4].replace(/,/g, ""), 10),
        amount: parseInt(m[5].replace(/,/g, ""), 10),
      });
    }
  }
  return lines;
}

export function parseInvoiceMeta(invoiceText: string): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const line of invoiceText.split("\n")) {
    const m = line.match(/^\|\s*([^|]+?)\s*\|\s*\*?\*?([^|]+?)\*?\*?\s*\|$/);
    if (m && m[1].trim() && !/^-+$/.test(m[1])) {
      meta[m[1].trim().replace(/\*/g, "")] = m[2].trim().replace(/\*\*/g, "");
    }
  }
  return meta;
}
