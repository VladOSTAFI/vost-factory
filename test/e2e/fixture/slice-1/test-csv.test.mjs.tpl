import assert from "node:assert/strict";
import { test } from "node:test";
import { toCsvLine } from "../src/csv.mjs";

test("quotes fields with commas and quotes", () => assert.equal(toCsvLine(["a", "b,c", 'd"e']), 'a,"b,c","d""e"'));
