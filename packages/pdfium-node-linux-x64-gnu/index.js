import { createRequire } from "node:module";
import { encodeImage } from "./image-codecs.js";

const require = createRequire(import.meta.url);
const native = require("./prebuilds/linux-x64-gnu/pdfium_node_native.node");

export function getNativeBuildInfo() {
  return native.getNativeBuildInfo();
}

export async function renderPdfThumbnailsNative(pdf, options = {}) {
  if (options.timeoutMs <= 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  const maxOutputBytes = options.maxOutputBytes ?? 32 * 1024 * 1024;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 32 * 1024 * 1024) {
    throw Object.assign(new Error("maxOutputBytes must be between 1 and 33554432."), {
      code: "PDFIUM_NODE_INVALID_OPTIONS",
    });
  }

  let remainingBytes = maxOutputBytes;
  const thumbnails = [];
  native.renderPdfPagesRaw(pdf, options, (page, width, height, rgba) => {
    const data = encodeImage(options.format, width, height, rgba, options.quality);
    if (data.byteLength > remainingBytes) {
      throw Object.assign(new Error("Encoded thumbnails exceed maxOutputBytes."), {
        code: "PDFIUM_NODE_OUTPUT_LIMIT_EXCEEDED",
      });
    }
    remainingBytes -= data.byteLength;
    thumbnails.push({
      page,
      width,
      height,
      mimeType: options.format === "jpeg" ? "image/jpeg" : "image/png",
      data,
    });
  });
  return thumbnails;
}
