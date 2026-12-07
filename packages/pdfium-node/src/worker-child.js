import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { ErrorCodes, PdfiumNodeError } from "./errors.js";
import { loadNativePackage } from "./platform.js";

if (isMainThread) {
  process.on("disconnect", () => process.exit(0));
  process.once("message", render);
} else {
  const { deadline, parentPid } = workerData;
  // This event loop stays responsive during synchronous PDFium calls.
  const check = () => {
    if (Date.now() >= deadline || process.ppid !== parentPid) {
      process.kill(process.pid, "SIGKILL");
    }
  };
  check();
  setInterval(check, 100);
  parentPort.postMessage("ready");
}

async function render(message) {
  if (message?.type !== "render") {
    return;
  }

  try {
    const watchdog = new Worker(new URL(import.meta.url), {
      workerData: { deadline: message.deadline, parentPid: message.parentPid },
      execArgv: [],
    });
    await new Promise((resolve, reject) => {
      watchdog.once("message", resolve);
      watchdog.on("error", reject);
    });
    watchdog.on("error", () => process.kill(process.pid, "SIGKILL"));

    const nativePackage = await loadNativePackage();

    if (typeof nativePackage.renderPdfThumbnailsNative !== "function") {
      throw new PdfiumNodeError(
        ErrorCodes.PdfiumError,
        "Native package does not expose renderPdfThumbnailsNative."
      );
    }

    const result = await nativePackage.renderPdfThumbnailsNative(
      message.pdf,
      message.options
    );

    sendAndExit({
      type: "success",
      result,
    });
  } catch (error) {
    sendAndExit({
      type: "error",
      error: serializeError(error),
    });
  }
}

function serializeError(error) {
  if (error instanceof PdfiumNodeError) {
    return {
      code: error.code,
      message: error.message,
      metadata: error.metadata,
    };
  }

  if (
    error instanceof Error &&
    typeof error.code === "string" &&
    error.code.startsWith("PDFIUM_NODE_")
  ) {
    return {
      code: error.code,
      message: error.message,
      metadata: {},
    };
  }

  return {
    code: ErrorCodes.PdfiumError,
    message: error instanceof Error ? error.message : "Unknown native render error.",
    metadata: {},
  };
}

function sendAndExit(message) {
  if (!process.send) {
    process.exit(0);
    return;
  }

  process.send(message, () => {
    process.exit(0);
  });
}
