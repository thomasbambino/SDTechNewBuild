import { cn } from "@/lib/utils";

/**
 * Renders a post body with light structure: blank lines split paragraphs,
 * lines starting with "-", "*" or "•" become bullets, lines starting with
 * "1." or "1)" become a numbered list. Anything else is plain text.
 * No HTML, no markdown beyond that.
 */
export type PostBlock =
  | { type: "p"; lines: string[] }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] };

const UL = /^\s*[-*•]\s+(.*)$/;
const OL = /^\s*\d+[.)]\s+(.*)$/;

export function parsePostBody(text: string): PostBlock[] {
  const blocks: PostBlock[] = [];
  let cur: PostBlock | null = null;
  const flush = () => { if (cur) { blocks.push(cur); cur = null; } };

  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trimEnd();
    const ul = UL.exec(line);
    const ol = OL.exec(line);
    if (ul) {
      if (!cur || cur.type !== "ul") { flush(); cur = { type: "ul", items: [] }; }
      cur.items.push(ul[1].trim());
    } else if (ol) {
      if (!cur || cur.type !== "ol") { flush(); cur = { type: "ol", items: [] }; }
      cur.items.push(ol[1].trim());
    } else if (line.trim() === "") {
      flush();
    } else if (cur && cur.type !== "p" && /^\s+\S/.test(raw)) {
      // Indented line under a list item continues that item.
      cur.items[cur.items.length - 1] += " " + line.trim();
    } else if (cur && cur.type === "p") {
      cur.lines.push(line);
    } else {
      flush();
      cur = { type: "p", lines: [line] };
    }
  }
  flush();
  return blocks;
}

export function hasListSyntax(text: string | null | undefined): boolean {
  return !!text && text.split("\n").some(l => UL.test(l) || OL.test(l));
}

export default function PostBody({ text, className }: { text: string; className?: string }) {
  const blocks = parsePostBody(text);
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {blocks.map((b, i) =>
        b.type === "p" ? (
          <p key={i} className="whitespace-pre-wrap">{b.lines.join("\n")}</p>
        ) : b.type === "ul" ? (
          <ul key={i} className="flex list-disc flex-col gap-1 pl-5 marker:text-muted-foreground">
            {b.items.map((it, j) => <li key={j}>{it}</li>)}
          </ul>
        ) : (
          <ol key={i} className="flex list-decimal flex-col gap-1 pl-5 marker:font-semibold marker:text-muted-foreground">
            {b.items.map((it, j) => <li key={j}>{it}</li>)}
          </ol>
        )
      )}
    </div>
  );
}
