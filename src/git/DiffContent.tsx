import { classHighlighter, highlightTree } from "@lezer/highlight";
import { useMemo } from "react";
import { language } from "../editor/languages";
import { changedRange, splitRows, type DiffHunk, type DiffLine } from "./patch";

type Range = { from: number; to: number };
type Token = Range & { className: string };
type Side = "old" | "new";

function highlight(lines: DiffLine[], side: Side, file: string) {
  const tokens = new Map<DiffLine, Token[]>();
  const visible = lines.filter((line) =>
    side === "old" ? line.oldLine !== undefined : line.newLine !== undefined,
  );
  const text = visible.map((line) => line.text).join("\n");
  const syntax = language(file, text);
  if (Array.isArray(syntax) || text.length > 140_000) return tokens;
  let index = 0,
    start = 0;
  const parser = "language" in syntax ? syntax.language.parser : syntax.parser;
  highlightTree(parser.parse(text), classHighlighter, (from, to, className) => {
    while (index < visible.length && start < to) {
      const line = visible[index];
      const end = start + line.text.length;
      if (from < end && to > start) {
        const lineTokens = tokens.get(line) || [];
        lineTokens.push({
          from: Math.max(0, from - start),
          to: Math.min(end, to) - start,
          className,
        });
        tokens.set(line, lineTokens);
      }
      if (to <= end) break;
      start = end + 1;
      index++;
    }
  });
  return tokens;
}

function DiffCell({
  line,
  tokens,
  changed,
  side,
}: {
  line?: DiffLine;
  tokens?: Token[];
  changed?: Range;
  side: Side | "inline";
}) {
  if (!line) return <div className="git-line empty" aria-hidden="true" />;
  const text = line.text.replace(/\r$/, "");
  const styled = tokens || [];
  const boundaries = [
    ...new Set(
      [
        0,
        text.length,
        ...styled.flatMap(({ from, to }) => [from, to]),
        ...(changed ? [changed.from, changed.to] : []),
      ].map((offset) => Math.min(offset, text.length)),
    ),
  ].sort((a, b) => a - b);
  const chunks = [];
  let index = 0;
  for (let i = 1; i < boundaries.length; i++) {
    const from = boundaries[i - 1],
      to = boundaries[i];
    while (styled[index] && styled[index].to <= from) index++;
    const token = styled[index]?.from <= from ? styled[index].className : "";
    const edited = changed && from >= changed.from && to <= changed.to;
    const content = text.slice(from, to);
    chunks.push(
      token || edited ? (
        <span key={from} className={`${token}${edited ? " git-edited" : ""}`}>
          {content}
        </span>
      ) : (
        content
      ),
    );
  }
  return (
    <div className={`git-line ${line.kind} ${side}`}>
      {side !== "new" && (
        <span className="git-ln" aria-hidden="true">
          {line.oldLine}
        </span>
      )}
      {side !== "old" && (
        <span className="git-ln" aria-hidden="true">
          {line.newLine}
        </span>
      )}
      <span className="git-line-sign" aria-hidden="true">
        {line.kind === "added" ? "+" : line.kind === "removed" ? "−" : ""}
      </span>
      <code>
        {chunks}
        {line.noNewline && (
          <span className="git-eof" title="No newline at end of file">
            ↵
          </span>
        )}
      </code>
    </div>
  );
}

export function DiffContent({
  hunk,
  file,
  split,
}: {
  hunk: DiffHunk;
  file: string;
  split: boolean;
}) {
  const tokens = useMemo(
    () => ({
      old: highlight(hunk.lines, "old", file),
      new: highlight(hunk.lines, "new", file),
    }),
    [hunk, file],
  );
  const rows = useMemo(() => splitRows(hunk.lines), [hunk]);
  const ranges = useMemo(() => {
    const result = new Map<DiffLine, Range>();
    for (const [before, after] of rows) {
      if (!before || !after || before === after) continue;
      const range = changedRange(before.text, after.text);
      if (range.old.from !== 0 || range.old.to !== before.text.length)
        result.set(before, range.old);
      if (range.new.from !== 0 || range.new.to !== after.text.length)
        result.set(after, range.new);
    }
    return result;
  }, [rows]);
  if (split)
    return rows.map(([before, after], index) => (
      <div className="git-pair" key={index}>
        <DiffCell
          side="old"
          line={before}
          tokens={before && tokens.old.get(before)}
          changed={before && ranges.get(before)}
        />
        <DiffCell
          side="new"
          line={after}
          tokens={after && tokens.new.get(after)}
          changed={after && ranges.get(after)}
        />
      </div>
    ));
  return hunk.lines.map((line, index) => (
    <DiffCell
      key={index}
      side="inline"
      line={line}
      tokens={tokens[line.kind === "removed" ? "old" : "new"].get(line)}
      changed={ranges.get(line)}
    />
  ));
}
