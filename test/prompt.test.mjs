import assert from "node:assert/strict";
import { existsSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { RequestError } from "@agentclientprotocol/sdk";
import { convertPromptToKomaInput } from "../dist/prompt.js";

test("convertPromptToKomaInput concatenates text blocks", async () => {
  const { input, cleanup } = await convertPromptToKomaInput([
    { type: "text", text: "First paragraph" },
    { type: "text", text: "Second paragraph" },
  ]);
  try {
    assert.equal(input.text, "First paragraph\n\nSecond paragraph");
    assert.equal(input.attachments, undefined);
  } finally {
    await cleanup();
  }
});

test("convertPromptToKomaInput writes base64 images to temp files and cleans them up", async () => {
  const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
  const { input, cleanup } = await convertPromptToKomaInput([
    {
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
      uri: "file:///tmp/screenshot.png",
    },
  ]);

  assert.ok(input.text.length > 0, "image-only prompt gets non-blank fallback text");
  assert.equal(input.attachments?.length, 1);
  const att = input.attachments[0];
  assert.equal(att.kind, "image_file");
  assert.ok(att.path.endsWith(".png"));
  assert.ok(existsSync(att.path), "temp image file exists before cleanup");

  await cleanup();
  assert.ok(!existsSync(att.path), "temp image file is deleted on cleanup");
});

test("convertPromptToKomaInput turns embedded text resources into pasted_text attachments", async () => {
  const { input, cleanup } = await convertPromptToKomaInput([
    { type: "text", text: "Explain this file" },
    {
      type: "resource",
      resource: {
        uri: "file:///workspace/src/main.ts",
        mimeType: "text/typescript",
        text: "export const answer = 42;\n",
      },
    },
  ]);
  try {
    assert.equal(input.text, "Explain this file");
    assert.deepEqual(input.attachments, [
      {
        kind: "pasted_text",
        name: "file:///workspace/src/main.ts",
        text: "export const answer = 42;\n",
      },
    ]);
  } finally {
    await cleanup();
  }
});

test("convertPromptToKomaInput attaches existing local image resource_links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "koma-acp-test-"));
  const imgPath = join(dir, "diagram.png");
  writeFileSync(imgPath, Buffer.from("89504e470d0a1a0a", "hex"));
  try {
    const { input, cleanup } = await convertPromptToKomaInput([
      { type: "text", text: "Check diagram" },
      {
        type: "resource_link",
        name: "diagram.png",
        uri: pathToFileURL(imgPath).href,
        mimeType: "image/png",
      },
    ]);
    try {
      assert.match(input.text, /diagram\.png/);
      assert.deepEqual(input.attachments, [{ kind: "image_file", path: imgPath }]);
    } finally {
      await cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("convertPromptToKomaInput rejects empty prompts and unsupported audio blocks", async () => {
  await assert.rejects(
    () => convertPromptToKomaInput([{ type: "text", text: "   " }]),
    (err) => err instanceof RequestError && err.code === -32602,
  );

  await assert.rejects(
    () =>
      convertPromptToKomaInput([
        { type: "audio", mimeType: "audio/wav", data: "AAAA" },
      ]),
    (err) => err instanceof RequestError && err.code === -32602,
  );
});
