import assert from "node:assert/strict";
import { test } from "node:test";
import { exportRows } from "../src/export.mjs";

test("exports a header and rows", () => assert.equal(exportRows(["x", "y"], [[1, "a,b"]]), 'x,y\n1,"a,b"'));
