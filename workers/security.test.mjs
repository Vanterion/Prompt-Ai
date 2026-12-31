import test from "node:test";
import assert from "node:assert/strict";
import { readBoundedJson, constantTimeEqual } from "./jarvis-ai.js";
import { readBoundedText, readBoundedJson as readProxyJson } from "./jarvis-v2.js";

function streamedRequest(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Request("https://jarvis.example/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    duplex: "half"
  });
}

test("Jarvis API rejects streamed JSON above its byte limit", async () => {
  const result = await readBoundedJson(streamedRequest(["x".repeat(17 * 1024)]), 16 * 1024);
  assert.deepEqual(result, { ok: false, tooLarge: true });
});

test("Jarvis API parses valid JSON within its byte limit", async () => {
  const result = await readBoundedJson(streamedRequest(['{"question":"Hello"}']), 16 * 1024);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { question: "Hello" });
});

test("Jarvis proxy bounds text and JSON bodies", async () => {
  const text = await readBoundedText(streamedRequest(["hello"]), 16);
  assert.deepEqual(text, { ok: true, value: "hello" });
  const parsed = await readProxyJson(streamedRequest(['{"token":"abc"}']), 64);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.value, { token: "abc" });
});

test("Jarvis proxy rejects oversized streamed bodies without Content-Length", async () => {
  const result = await readBoundedText(streamedRequest(["x".repeat(17 * 1024)]), 16 * 1024);
  assert.deepEqual(result, { ok: false, tooLarge: true });
});

test("client token comparison returns the same result for equal and unequal values", async () => {
  assert.equal(await constantTimeEqual("Bearer secret-a", "Bearer secret-a"), true);
  assert.equal(await constantTimeEqual("Bearer secret-a", "Bearer secret-b"), false);
});
