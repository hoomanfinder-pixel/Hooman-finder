import test from "node:test";
import assert from "node:assert/strict";
import { decodeHtmlEntities } from "../utils/decodeHtmlEntities.js";

test("decodes shelter biography bullet entities as readable text", () => {
  assert.equal(decodeHtmlEntities("Good with dogs &bull; House trained"), "Good with dogs • House trained");
  assert.equal(decodeHtmlEntities("Good with dogs &#8226; House trained"), "Good with dogs • House trained");
  assert.equal(decodeHtmlEntities("Good with dogs &#x2022; House trained"), "Good with dogs • House trained");
});

test("entity decoding stays single-pass and safe for React text rendering", () => {
  assert.equal(decodeHtmlEntities("&amp;bull;"), "&bull;");
  assert.equal(decodeHtmlEntities("&lt;script&gt;alert(1)&lt;/script&gt;"), "<script>alert(1)</script>");
  assert.equal(decodeHtmlEntities("&unknown;"), "&unknown;");
});
