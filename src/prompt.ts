import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RequestError, type ContentBlock } from "@agentclientprotocol/sdk";
import type { Attachment, HelloLimits, Input } from "@koma-community/sdk";

const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_ATTACHMENTS = 16;
const DEFAULT_MAX_PASTED_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES = 32 * 1024 * 1024; // 32 MiB

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
};

export interface ConvertedPrompt {
  input: Input;
  cleanup: () => Promise<void>;
}

/**
 * Converts an ACP `session/prompt` content block array into a Koma SDK `Input`
 * (`{ text, attachments? }`) while respecting Koma's attachment and payload bounds.
 *
 * Temporary files created for base64 image blocks are deleted by calling `cleanup()`
 * after `session.submit()` resolves (Koma ingests attachment bytes during submit).
 */
export async function convertPromptToKomaInput(
  blocks: readonly ContentBlock[],
  limits?: HelloLimits,
): Promise<ConvertedPrompt> {
  const maxTextBytes = limits?.text_bytes ?? DEFAULT_MAX_TEXT_BYTES;
  const maxAttachments = limits?.attachments?.count ?? DEFAULT_MAX_ATTACHMENTS;
  const maxPastedBytes = limits?.attachments?.pasted_bytes ?? DEFAULT_MAX_PASTED_BYTES;
  const maxTotalBytes = limits?.attachments?.total_bytes ?? DEFAULT_MAX_TOTAL_ATTACHMENT_BYTES;

  const textParts: string[] = [];
  const attachments: Attachment[] = [];
  let totalAttachmentBytes = 0;
  let tempDir: string | null = null;
  let imageIndex = 0;

  const ensureTempDir = async (): Promise<string> => {
    if (!tempDir) {
      tempDir = await mkdtemp(join(tmpdir(), "koma-acp-"));
    }
    return tempDir;
  };

  const cleanup = async (): Promise<void> => {
    if (tempDir) {
      const dir = tempDir;
      tempDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };

  const addImageBuffer = async (bytes: Buffer, mimeType: string, label?: string | null) => {
    const ext = imageExtensionForMime(mimeType);
    if (!ext) {
      throw RequestError.invalidParams(
        { mimeType },
        `Unsupported image MIME type for Koma: ${mimeType}`,
      );
    }
    if (bytes.byteLength === 0) {
      throw RequestError.invalidParams({ mimeType }, "Image content block is empty");
    }
    if (attachments.length >= maxAttachments) {
      throw RequestError.invalidParams(
        { maxAttachments },
        `Too many attachments for Koma (maximum ${maxAttachments})`,
      );
    }
    if (totalAttachmentBytes + bytes.byteLength > maxTotalBytes) {
      throw RequestError.invalidParams(
        { maxTotalBytes },
        `Total attachment size exceeds Koma limit (${maxTotalBytes} bytes)`,
      );
    }

    imageIndex += 1;
    const dir = await ensureTempDir();
    const safeBase = sanitizeFilenameStem(label) ?? `image-${imageIndex}`;
    const filePath = join(dir, `${safeBase}-${imageIndex}${ext}`);
    await writeFile(filePath, bytes);
    attachments.push({ kind: "image_file", path: filePath });
    totalAttachmentBytes += bytes.byteLength;
  };

  const addPastedText = (text: string, name?: string | null): boolean => {
    const byteLen = Buffer.byteLength(text, "utf8");
    if (
      byteLen === 0 ||
      attachments.length >= maxAttachments ||
      byteLen > maxPastedBytes ||
      totalAttachmentBytes + byteLen > maxTotalBytes
    ) {
      return false;
    }
    attachments.push({
      kind: "pasted_text",
      text,
      ...(name ? { name } : {}),
    });
    totalAttachmentBytes += byteLen;
    return true;
  };

  try {
    for (const block of blocks) {
      switch (block.type) {
        case "text": {
          if (block.text.length > 0) {
            textParts.push(block.text);
          }
          break;
        }

        case "image": {
          const bytes = decodeBase64(block.data, "image");
          const stem = block.uri ? stemFromUri(block.uri) : null;
          await addImageBuffer(bytes, block.mimeType, stem);
          break;
        }

        case "resource": {
          const res = block.resource;
          if ("text" in res) {
            const label = res.uri || "resource";
            if (!addPastedText(res.text, label)) {
              textParts.push(`[Resource: ${label}]\n${res.text}`);
            }
          } else {
            const mime = res.mimeType ?? "";
            if (mime.toLowerCase().startsWith("image/")) {
              const bytes = decodeBase64(res.blob, "resource");
              await addImageBuffer(bytes, mime, stemFromUri(res.uri));
            } else {
              textParts.push(
                `[Embedded binary resource: ${res.uri}${mime ? ` (${mime})` : ""}]`,
              );
            }
          }
          break;
        }

        case "resource_link": {
          const attachedLocalImage = await tryAttachLocalImageLink(
            block.uri,
            block.mimeType,
            attachments,
            totalAttachmentBytes,
            maxAttachments,
            maxTotalBytes,
          );
          if (attachedLocalImage !== null) {
            totalAttachmentBytes = attachedLocalImage;
          }
          const displayName = block.title ?? block.name;
          const desc = block.description ? ` — ${block.description}` : "";
          const localPath = tryFileUriToPath(block.uri);
          const ref = localPath ?? block.uri;
          textParts.push(`[Resource: ${displayName} (${ref})${desc}]`);
          break;
        }

        case "audio": {
          throw RequestError.invalidParams(
            { type: "audio" },
            "Audio content blocks are not supported by Koma",
          );
        }

        default: {
          const unknownBlock = block as { type?: string };
          throw RequestError.invalidParams(
            { type: unknownBlock.type ?? "unknown" },
            `Unsupported content block type: ${String(unknownBlock.type ?? "unknown")}`,
          );
        }
      }
    }

    let text = textParts.join("\n\n").trim();
    if (text.length === 0) {
      if (attachments.length > 0) {
        text = "Please inspect and respond to the attached content.";
      } else {
        throw RequestError.invalidParams(undefined, "Prompt must contain non-empty content");
      }
    }

    const textBytes = Buffer.byteLength(text, "utf8");
    if (textBytes > maxTextBytes) {
      throw RequestError.invalidParams(
        { textBytes, maxTextBytes },
        `Prompt text (${textBytes} bytes) exceeds Koma limit (${maxTextBytes} bytes)`,
      );
    }

    const input: Input =
      attachments.length > 0 ? { text, attachments } : { text };

    return { input, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

function imageExtensionForMime(mimeType: string): string | null {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return IMAGE_MIME_EXT[normalized] ?? null;
}

function decodeBase64(data: string, label: string): Buffer {
  const cleaned = data.trim();
  if (!cleaned) {
    throw RequestError.invalidParams(undefined, `Empty base64 payload in ${label} block`);
  }
  return Buffer.from(cleaned, "base64");
}

function tryFileUriToPath(uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

async function tryAttachLocalImageLink(
  uri: string,
  mimeType: string | null | undefined,
  attachments: Attachment[],
  totalAttachmentBytes: number,
  maxAttachments: number,
  maxTotalBytes: number,
): Promise<number | null> {
  if (!mimeType || !imageExtensionForMime(mimeType)) return null;
  const localPath = tryFileUriToPath(uri);
  if (!localPath) return null;
  if (attachments.length >= maxAttachments) return null;
  try {
    const info = await stat(localPath);
    if (!info.isFile() || info.size === 0) return null;
    if (totalAttachmentBytes + info.size > maxTotalBytes) return null;
    attachments.push({ kind: "image_file", path: localPath });
    return totalAttachmentBytes + info.size;
  } catch {
    return null;
  }
}

function stemFromUri(uri: string): string | null {
  const localPath = tryFileUriToPath(uri);
  const raw = localPath ? basename(localPath) : uri.split("/").pop() ?? "";
  const dot = raw.lastIndexOf(".");
  return dot > 0 ? raw.slice(0, dot) : raw || null;
}

function sanitizeFilenameStem(stem?: string | null): string | null {
  if (!stem) return null;
  const cleaned = stem.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return cleaned.length > 0 ? cleaned : null;
}
