import assert from "node:assert/strict";
import { test } from "node:test";
import { version } from "../src/index.mjs";

test("version", () => assert.equal(version, "0.0.0"));
