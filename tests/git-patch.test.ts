import assert from "node:assert/strict";
import test from "node:test";
import { changedRange, parsePatch, splitRows } from "../src/git/patch";

test("Git patch rows keep correct old and new line numbers and newline markers", () => {
  const patch = parsePatch(
    [
      "diff --git a/code.ts b/code.ts",
      "old mode 100644",
      "new mode 100755",
      "--- a/code.ts",
      "+++ b/code.ts",
      "@@ -6,3 +6,4 @@ export configuration",
      " context",
      "-before",
      "+after",
      "+additional line",
      " tail",
      "@@ -72 +73 @@ Another block",
      "-last line before",
      "+last after",
      "\\ No newline at end of file",
      "",
    ].join("\n"),
  );
  assert.deepEqual(patch.metadata, ["old mode 100644", "new mode 100755"]);
  assert.equal(patch.added, 3);
  assert.equal(patch.removed, 2);
  const [first, second] = patch.hunks;
  assert.deepEqual(
    splitRows(first.lines).map(([left, right]) => [
      left?.oldLine,
      right?.newLine,
    ]),
    [
      [6, 6],
      [7, 7],
      [undefined, 8],
      [8, 9],
    ],
  );
  assert.equal(second.lines[1].noNewline, true);
  assert.equal(second.lines[1].newLine, 73);
});

test("intraline highlighting keeps complete Unicode code points", () => {
  assert.deepEqual(changedRange("a🐟xyz", "a🐠xyz"), {
    old: { from: 1, to: 3 },
    new: { from: 1, to: 3 },
  });
});
