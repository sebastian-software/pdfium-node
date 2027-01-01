import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as pdfiumNode from "pdfium-node";
import {
  ErrorCodes,
  PdfiumNodeError,
  getPdfiumNodeBuildInfo,
  renderPdfThumbnails,
} from "pdfium-node";
import { normalizeRenderOptions } from "../packages/pdfium-node/src/options.js";
import { getPlatformPackageName } from "../packages/pdfium-node/src/platform.js";
import { renderInWorker } from "../packages/pdfium-node/src/worker.js";

const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const jpegStart = [255, 216];
const jpegEnd = [255, 217];

describe("public API surface", () => {
  it("exports the stable public symbols", () => {
    assert.deepEqual(Object.keys(pdfiumNode).sort(), [
      "ErrorCodes",
      "PdfiumNodeError",
      "getPdfiumNodeBuildInfo",
      "renderPdfThumbnails",
    ]);
  });

  it("keeps stable error code strings", () => {
    assert.deepEqual(ErrorCodes, {
      UnsupportedPlatform: "PDFIUM_NODE_UNSUPPORTED_PLATFORM",
      MissingNativePackage: "PDFIUM_NODE_MISSING_NATIVE_PACKAGE",
      InvalidOptions: "PDFIUM_NODE_INVALID_OPTIONS",
      InvalidPage: "PDFIUM_NODE_INVALID_PAGE",
      MalformedPdf: "PDFIUM_NODE_MALFORMED_PDF",
      EncryptedPdf: "PDFIUM_NODE_ENCRYPTED_PDF",
      PasswordRequired: "PDFIUM_NODE_PASSWORD_REQUIRED",
      IncorrectPassword: "PDFIUM_NODE_INCORRECT_PASSWORD",
      RenderTimeout: "PDFIUM_NODE_RENDER_TIMEOUT",
      OutputLimitExceeded: "PDFIUM_NODE_OUTPUT_LIMIT_EXCEEDED",
      PixelLimitExceeded: "PDFIUM_NODE_PIXEL_LIMIT_EXCEEDED",
      PdfiumError: "PDFIUM_NODE_PDFIUM_ERROR",
      WorkerCrashed: "PDFIUM_NODE_WORKER_CRASHED",
    });
  });
});

describe("getPdfiumNodeBuildInfo", () => {
  it("exposes wrapper and native build diagnostics", async () => {
    const info = await getPdfiumNodeBuildInfo();
    const expected = getExpectedNativePackage();

    assert.ok(expected);

    const wrapperPackage = await readPackageJson("packages/pdfium-node/package.json");
    const nativePackage = await readPackageJson(`${expected.packagePath}/package.json`);

    assert.equal(info.packageName, "pdfium-node");
    assert.equal(info.packageVersion, wrapperPackage.version);
    assert.equal(info.platformPackageName, expected.packageName);
    assert.equal(info.platformPackageVersion, nativePackage.version);
    assert.equal(info.platform, expected.platform);
    assert.equal(info.arch, expected.arch);
    assert.equal(info.pdfiumVersion, "chromium/7934");
    assert.equal(info.pdfiumRevision, "chromium/7934");
    assert.deepEqual(info.native, {
      backend: "node-api",
      platform: expected.platform,
      arch: expected.arch,
      pdfiumLinked: true,
      pdfiumSource: "bblanchon/pdfium-binaries",
      pdfiumRevision: "chromium/7934",
    });
  });
});

describe("renderPdfThumbnails", () => {
  it("rejects missing page requests", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, {}),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.InvalidOptions
    );
  });

  it("bounds the number of requested entries before starting a worker", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1, 1], maxPages: 1 }),
      { code: ErrorCodes.InvalidOptions }
    );
  });

  it("counts duplicate pages against the pixel and encoded output limits", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");
    const options = { pages: [1, 1], format: "png", maxWidth: 100 };
    await assert.rejects(
      () => renderPdfThumbnails(fixture, { ...options, maxTotalPixels: 10_000 }),
      { code: ErrorCodes.PixelLimitExceeded }
    );
    const [page] = await renderPdfThumbnails(fixture, { ...options, pages: [1] });
    await assert.rejects(
      () => renderPdfThumbnails(fixture, { ...options, maxOutputBytes: page.data.length }),
      { code: ErrorCodes.OutputLimitExceeded }
    );
  });

  it("rejects invalid page numbers", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [0] }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.InvalidPage
    );
  });

  it("rejects page numbers outside the native signed 32-bit range", async () => {
    const fixture = await readFile("fixtures/multi-page.pdf");
    for (const page of [2 ** 31, 2 ** 32 + 1, 2 ** 32 + 2, Number.MAX_SAFE_INTEGER]) {
      await assert.rejects(
        () => renderPdfThumbnails(fixture, { pages: [page], format: "png", maxWidth: 100 }),
        { code: ErrorCodes.InvalidPage }
      );
    }
  });

  it("rejects pixel and width limits outside the native unsigned 32-bit range", async () => {
    const fixture = await readFile("fixtures/multi-page.pdf");
    for (const option of ["maxPixels", "maxWidth"]) {
      for (const value of [2 ** 32, 2 ** 32 + 200, Number.MAX_SAFE_INTEGER]) {
        await assert.rejects(
          () => renderPdfThumbnails(fixture, { pages: [1], format: "png", [option]: value }),
          { code: ErrorCodes.InvalidOptions }
        );
      }
    }
  });

  it("preserves the native 32-bit boundary values in normalized options", () => {
    const options = normalizeRenderOptions(pdfBytes, {
      pages: [2 ** 31 - 1],
      maxWidth: 2 ** 32 - 1,
      maxPixels: 2 ** 32 - 1,
    });
    assert.deepEqual(options.pages, [2 ** 31 - 1]);
    assert.equal(options.maxWidth, 2 ** 32 - 1);
    assert.equal(options.maxPixels, 2 ** 32 - 1);
  });

  it("rejects conflicting size controls", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], maxWidth: 100, scale: 2 }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.InvalidOptions
    );
  });

  it("rejects transparent backgrounds in the MVP", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], background: "transparent" }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.InvalidOptions
    );
  });

  it("rejects password input in the stable API", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], password: "secret" }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.PasswordRequired
    );
  });

  it("returns a typed error for incomplete PDF input", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1] }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.MalformedPdf
    );
  });

  it("enforces render timeouts in the worker path", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], timeoutMs: 1 }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.RenderTimeout
    );
  });

  it("does not leave timed-out worker processes alive", async () => {
    let workerPid;

    await assert.rejects(
      () =>
        renderInWorker(
          pdfBytes,
          { pages: [1], timeoutMs: 20 },
          {
            workerPath: new URL("../fixtures/hang-worker.js", import.meta.url),
            onSpawn: (child) => {
              workerPid = child.pid;
            },
          }
        ),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.RenderTimeout
    );

    assert.equal(isProcessRunning(workerPid), false);
  });

  it("returns a typed error when the worker exits early", async () => {
    await assert.rejects(
      () =>
        renderInWorker(
          pdfBytes,
          { pages: [1], timeoutMs: 5000 },
          { workerPath: new URL("../fixtures/crash-worker.js", import.meta.url) }
        ),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.WorkerCrashed
    );
  });

  it("renders a simple vector PDF page to PNG", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");
    const [thumbnail] = await renderPdfThumbnails(fixture, {
      pages: [1],
      format: "png",
      maxWidth: 200,
    });

    assert.equal(thumbnail.page, 1);
    assert.equal(thumbnail.width, 200);
    assert.equal(thumbnail.height, 200);
    assert.equal(thumbnail.mimeType, "image/png");
    assert.deepEqual(Array.from(thumbnail.data.slice(0, 8)), pngSignature);
    assert.ok(thumbnail.data.byteLength > 100);
  });

  it("uses scale when maxWidth is omitted", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");
    const [thumbnail] = await renderPdfThumbnails(fixture, {
      pages: [1],
      format: "png",
      scale: 0.5,
    });

    assert.equal(thumbnail.page, 1);
    assert.equal(thumbnail.width, 100);
    assert.equal(thumbnail.height, 100);
    assert.equal(thumbnail.mimeType, "image/png");
    assert.deepEqual(Array.from(thumbnail.data.slice(0, 8)), pngSignature);
  });

  it("preserves requested order and duplicate pages", async () => {
    const fixture = await readFile("fixtures/multi-page.pdf");
    const thumbnails = await renderPdfThumbnails(fixture, {
      pages: [2, 1, 2],
      format: "png",
      maxWidth: 100,
    });

    assert.deepEqual(
      thumbnails.map((thumbnail) => thumbnail.page),
      [2, 1, 2]
    );
    assert.equal(thumbnails.length, 3);
  });

  it("renders an image-heavy PDF page to PNG", async () => {
    const fixture = await readFile("fixtures/image-heavy.pdf");
    const [thumbnail] = await renderPdfThumbnails(fixture, {
      pages: [1],
      format: "png",
      maxWidth: 160,
    });

    assert.equal(thumbnail.page, 1);
    assert.equal(thumbnail.width, 160);
    assert.equal(thumbnail.height, 160);
    assert.equal(thumbnail.mimeType, "image/png");
    assert.deepEqual(Array.from(thumbnail.data.slice(0, 8)), pngSignature);
  });

  it("returns a typed error for malformed PDFs", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], format: "png" }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.MalformedPdf
    );
  });

  it("enforces maxPixels before returning image bytes", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");

    await assert.rejects(
      () =>
        renderPdfThumbnails(fixture, {
          pages: [1],
          format: "png",
          maxWidth: 200,
          maxPixels: 100,
        }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.PixelLimitExceeded
    );
  });

  it("returns a typed error for encrypted PDFs without password support", async () => {
    const fixture = await readFile("fixtures/encrypted.pdf");

    await assert.rejects(
      () => renderPdfThumbnails(fixture, { pages: [1], format: "png" }),
      (error) =>
        error instanceof PdfiumNodeError &&
        (error.code === ErrorCodes.PasswordRequired ||
          error.code === ErrorCodes.EncryptedPdf)
    );
  });

  it("renders JPEG output with explicit quality", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");

    const [thumbnail] = await renderPdfThumbnails(fixture, {
      pages: [1],
      format: "jpeg",
      quality: 80,
      maxWidth: 120,
    });

    assert.equal(thumbnail.page, 1);
    assert.equal(thumbnail.width, 120);
    assert.equal(thumbnail.height, 120);
    assert.equal(thumbnail.mimeType, "image/jpeg");
    assert.deepEqual(Array.from(thumbnail.data.slice(0, 2)), jpegStart);
    assert.deepEqual(Array.from(thumbnail.data.slice(-2)), jpegEnd);
    assert.deepEqual(readJpegDimensions(thumbnail.data), { width: 120, height: 120 });
    assert.ok(thumbnail.data.byteLength > 100);
  });

  it("rejects invalid JPEG quality values", async () => {
    await assert.rejects(
      () => renderPdfThumbnails(pdfBytes, { pages: [1], format: "jpeg", quality: 0 }),
      (error) =>
        error instanceof PdfiumNodeError &&
        error.code === ErrorCodes.InvalidOptions
    );
  });

  it("handles repeated render calls", async () => {
    const fixture = await readFile("fixtures/simple-one-page.pdf");

    for (let index = 0; index < 3; index += 1) {
      const [thumbnail] = await renderPdfThumbnails(fixture, {
        pages: [1],
        format: "png",
        maxWidth: 80,
      });

      assert.equal(thumbnail.width, 80);
      assert.equal(thumbnail.mimeType, "image/png");
    }
  });
});

function isProcessRunning(pid) {
  assert.equal(typeof pid, "number");

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }

    throw error;
  }
}

function readJpegDimensions(bytes) {
  let offset = 2;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw new Error("Invalid JPEG marker");
    }

    const marker = bytes[offset + 1];
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];

    if (marker === 0xc0) {
      return {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }

    offset += 2 + length;
  }

  throw new Error("JPEG SOF0 marker not found");
}

describe("platform package resolution", () => {
  it("maps macOS arm64", () => {
    assert.equal(
      getPlatformPackageName("darwin", "arm64"),
      "pdfium-node-darwin-arm64"
    );
  });

  it("maps Linux x64 glibc", () => {
    assert.equal(
      getPlatformPackageName("linux", "x64"),
      "pdfium-node-linux-x64-gnu"
    );
  });

  it("does not claim Windows support", () => {
    assert.equal(getPlatformPackageName("win32", "x64"), null);
  });
});

function getExpectedNativePackage() {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return {
      packageName: "pdfium-node-darwin-arm64",
      packagePath: "packages/pdfium-node-darwin-arm64",
      platform: "darwin",
      arch: "arm64",
    };
  }

  if (process.platform === "linux" && process.arch === "x64") {
    return {
      packageName: "pdfium-node-linux-x64-gnu",
      packagePath: "packages/pdfium-node-linux-x64-gnu",
      platform: "linux",
      arch: "x64",
    };
  }

  return null;
}

async function readPackageJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
