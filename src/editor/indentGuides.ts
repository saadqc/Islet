import { RangeSetBuilder, type Text } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

function columns(text: string, tabSize: number) {
  let count = 0;
  for (const char of text)
    count += char === "\t" ? tabSize - (count % tabSize) : 1;
  return count;
}

function neighborIndent(
  doc: Text,
  lineNumber: number,
  step: number,
  tabSize: number,
) {
  for (let n = lineNumber + step; n >= 1 && n <= doc.lines; n += step) {
    const text = doc.line(n).text;
    if (/\S/.test(text))
      return columns(text.match(/^[\t ]*/)?.[0] || "", tabSize);
  }
  return 0;
}

function guides(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc,
    tabSize = view.state.tabSize;
  const blankWidths = new Map<number, number>();
  let lastLine = 0;
  for (const range of view.visibleRanges) {
    for (
      let line = doc.lineAt(range.from);
      line.from <= range.to;
      line = doc.line(line.number + 1)
    ) {
      if (line.number !== lastLine) {
        const prefix = line.text.match(/^[\t ]*/)?.[0] || "";
        let width = columns(prefix, tabSize);
        if (!line.text.length) {
          let blankWidth = blankWidths.get(line.number);
          if (blankWidth === undefined) {
            let end = line.number;
            while (end < doc.lines && !doc.line(end + 1).text.length) end++;
            blankWidth = Math.min(
              neighborIndent(doc, line.number, -1, tabSize),
              neighborIndent(doc, end, 1, tabSize),
            );
            for (let n = line.number; n <= end; n++)
              blankWidths.set(n, blankWidth);
          }
          width = blankWidth;
        }
        if (width)
          builder.add(
            line.from,
            line.from,
            Decoration.line({
              class: "cm-indent-guides",
              attributes: { style: `--islet-indent-width: ${width}ch` },
            }),
          );
        lastLine = line.number;
      }
      if (line.number === doc.lines) break;
    }
  }
  return builder.finish();
}

export const indentGuides = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = guides(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged)
        this.decorations = guides(update.view);
    }
  },
  { decorations: (value) => value.decorations },
);
