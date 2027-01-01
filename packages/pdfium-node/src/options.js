import { invalidOptions, ErrorCodes, PdfiumNodeError } from "./errors.js";

const supportedFormats = new Set(["jpeg", "png"]);
const MAX_NATIVE_PAGE = 2 ** 31 - 1;
const MAX_NATIVE_UINT = 2 ** 32 - 1;

export function normalizeRenderOptions(pdf, options) {
  if (!(pdf instanceof Uint8Array)) {
    throw invalidOptions("PDF input must be a Uint8Array or Buffer.");
  }

  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw invalidOptions("Render options must be an object.");
  }

  const maxPages = validateOptionalIntegerRange(options.maxPages, "maxPages", 1, 32) ?? 32;
  const maxTotalPixels =
    validateOptionalIntegerRange(options.maxTotalPixels, "maxTotalPixels", 1, 16_000_000) ??
    16_000_000;
  const maxOutputBytes =
    validateOptionalIntegerRange(options.maxOutputBytes, "maxOutputBytes", 1, 32 * 1024 * 1024) ??
    32 * 1024 * 1024;
  const pages = validatePages(options.pages, maxPages);
  const format = validateFormat(options.format ?? "jpeg");
  const scale = validateOptionalPositiveNumber(options.scale, "scale");
  const maxWidth =
    validateOptionalIntegerRange(options.maxWidth, "maxWidth", 1, MAX_NATIVE_UINT) ??
    (scale === undefined ? 1000 : undefined);
  const quality = validateOptionalIntegerRange(options.quality, "quality", 1, 100) ?? 72;
  const timeoutMs = validateOptionalPositiveInteger(options.timeoutMs, "timeoutMs") ?? 5000;
  const maxPixels =
    validateOptionalIntegerRange(options.maxPixels, "maxPixels", 1, MAX_NATIVE_UINT) ??
    4_000_000;
  const maxInputBytes = validateOptionalPositiveInteger(options.maxInputBytes, "maxInputBytes");
  const background = options.background ?? "white";

  if (scale !== undefined && options.maxWidth !== undefined) {
    throw invalidOptions("Use either maxWidth or scale, not both.", {
      options: ["maxWidth", "scale"],
    });
  }

  if (background !== "white") {
    throw invalidOptions("Only a white background is supported in the MVP.", {
      background,
    });
  }

  if (options.password !== undefined) {
    throw new PdfiumNodeError(
      ErrorCodes.PasswordRequired,
      "Password-protected PDFs are not supported by the stable API."
    );
  }

  if (maxInputBytes !== undefined && pdf.byteLength > maxInputBytes) {
    throw invalidOptions("PDF input exceeds maxInputBytes.", {
      maxInputBytes,
      byteLength: pdf.byteLength,
    });
  }

  return {
    pages,
    maxWidth,
    scale,
    format,
    quality,
    timeoutMs,
    maxPixels,
    maxPages,
    maxTotalPixels,
    maxOutputBytes,
    maxInputBytes,
    background,
  };
}

function validatePages(pages, maxPages) {
  if (!Array.isArray(pages) || pages.length === 0) {
    throw invalidOptions("pages must be a non-empty array of 1-based page numbers.");
  }

  if (pages.length > maxPages) {
    throw invalidOptions("The number of requested pages exceeds maxPages.", { maxPages });
  }

  return Array.from(pages, (page, index) => {
    if (!Number.isInteger(page) || page < 1 || page > MAX_NATIVE_PAGE) {
      throw new PdfiumNodeError(
        ErrorCodes.InvalidPage,
        `pages must contain 1-based page numbers from 1 to ${MAX_NATIVE_PAGE}.`,
        { index, page }
      );
    }

    return page;
  });
}

function validateFormat(format) {
  if (!supportedFormats.has(format)) {
    throw invalidOptions("format must be either jpeg or png.", { format });
  }

  return format;
}

function validateOptionalPositiveInteger(value, name) {
  if (value === undefined) {
    return undefined;
  }

  if (!Number.isInteger(value) || value <= 0) {
    throw invalidOptions(`${name} must be a positive integer.`, { [name]: value });
  }

  return value;
}

function validateOptionalPositiveNumber(value, name) {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw invalidOptions(`${name} must be a positive number.`, { [name]: value });
  }

  return value;
}

function validateOptionalIntegerRange(value, name, min, max) {
  if (value === undefined) {
    return undefined;
  }

  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalidOptions(`${name} must be an integer from ${min} to ${max}.`, {
      [name]: value,
      min,
      max,
    });
  }

  return value;
}
