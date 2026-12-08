export type Scope = "all" | "staged" | "unstaged" | "untracked" | "branch";

export interface GitChange {
  scope: Exclude<Scope, "all">;
  status: string;
  path: string;
  previousPath?: string;
}

export interface GitSummary {
  repository: string;
  branch: string | null;
  entries: GitChange[];
}

export type GitPatch =
  { kind: "binary" | "large" } | { kind: "patch"; patch: string };

export interface DiffLine {
  kind: "context" | "added" | "removed";
  text: string;
  oldLine?: number;
  newLine?: number;
  noNewline?: boolean;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export function parsePatch(patch: string) {
  const hunks: DiffHunk[] = [],
    metadata: string[] = [];
  let current: DiffHunk | undefined,
    oldLine = 0,
    newLine = 0,
    remainingOld = 0,
    remainingNew = 0,
    added = 0,
    removed = 0;
  for (const raw of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      remainingOld = Number(header[2] ?? 1);
      remainingNew = Number(header[4] ?? 1);
      current = { header: raw, lines: [] };
      hunks.push(current);
      continue;
    }
    if (raw.startsWith("diff --git ") || raw.startsWith("diff --cc ")) {
      current = undefined;
      continue;
    }
    if (!current) {
      if (
        /^(?:old mode |new mode |new file mode |deleted file mode |similarity index )/.test(
          raw,
        )
      )
        metadata.push(raw);
      continue;
    }
    if (raw === "\\ No newline at end of file") {
      const line = current.lines.at(-1);
      if (line) line.noNewline = true;
      continue;
    }
    if (!remainingOld && !remainingNew) continue;
    const text = raw.slice(1);
    if (raw[0] === " " && remainingOld && remainingNew) {
      current.lines.push({
        kind: "context",
        text,
        oldLine: oldLine++,
        newLine: newLine++,
      });
      remainingOld--;
      remainingNew--;
    } else if (raw[0] === "-" && remainingOld) {
      current.lines.push({ kind: "removed", text, oldLine: oldLine++ });
      remainingOld--;
      removed++;
    } else if (raw[0] === "+" && remainingNew) {
      current.lines.push({ kind: "added", text, newLine: newLine++ });
      remainingNew--;
      added++;
    }
  }
  return { hunks, metadata, added, removed };
}

export function splitRows(lines: DiffLine[]) {
  const rows: [DiffLine | undefined, DiffLine | undefined][] = [];
  let before: DiffLine[] = [],
    after: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(before.length, after.length); i++)
      rows.push([before[i], after[i]]);
    before = [];
    after = [];
  };
  for (const line of lines) {
    if (line.kind === "context") {
      flush();
      rows.push([line, line]);
    } else {
      (line.kind === "removed" ? before : after).push(line);
    }
  }
  flush();
  return rows;
}

export function changedRange(before: string, after: string) {
  const left = [...before],
    right = [...after];
  let start = 0,
    end = 0,
    from = 0,
    suffix = 0;
  while (
    start < left.length &&
    start < right.length &&
    left[start] === right[start]
  )
    from += left[start++].length;
  while (
    end < left.length - start &&
    end < right.length - start &&
    left[left.length - end - 1] === right[right.length - end - 1]
  )
    suffix += left[left.length - ++end].length;
  return {
    old: { from, to: before.length - suffix },
    new: { from, to: after.length - suffix },
  };
}

export function changeKey(change: GitChange) {
  return `${change.scope}\0${change.path}`;
}
