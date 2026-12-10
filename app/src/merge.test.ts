// Run: node app/src/merge.test.ts
import assert from "node:assert/strict";
import { merge3 } from "./merge.ts";

const base = "a\nb\nc\nd\ne\n";
// Edits in different places both survive.
assert.deepEqual(merge3(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n"), { text: "A\nb\nc\nd\nE\n", conflicts: 0 });
// Insertions and deletions on different sides.
assert.deepEqual(merge3(base, "a\nx\nb\nc\nd\ne\n", "a\nb\nc\ne\n"), { text: "a\nx\nb\nc\ne\n", conflicts: 0 });
// The same edit on both sides is taken once.
assert.deepEqual(merge3(base, "a\nB\nc\nd\ne\n", "a\nB\nc\nd\ne\n"), { text: "a\nB\nc\nd\ne\n", conflicts: 0 });
// Different edits to the same line conflict.
assert.deepEqual(merge3(base, "a\nM\nc\nd\ne\n", "a\nT\nc\nd\ne\n", "Yonder", "remote"), {
  text: "a\n<<<<<<< Yonder\nM\n=======\nT\n>>>>>>> remote\nc\nd\ne\n",
  conflicts: 1,
});
// No final newline, and empty texts.
assert.deepEqual(merge3("a\nb\nc", "A\nb\nc", "a\nb\nC"), { text: "A\nb\nC", conflicts: 0 });
// Adjacent edits conflict, as in git.
assert.equal(merge3("a\nb\n", "A\nb\n", "a\nB\n")!.conflicts, 1);
assert.deepEqual(merge3("", "x\n", ""), { text: "x\n", conflicts: 0 });
// One side unchanged gives the other side exactly.
const big = Array.from({ length: 2000 }, (_, i) => `line ${i}\n`).join("");
const edited = big.replace("line 7\n", "seven\n").replace("line 1500\n", "");
assert.equal(merge3(big, big, edited)!.text, edited);
assert.equal(merge3(big, edited, big)!.text, edited);
console.log("merge3 ok");
