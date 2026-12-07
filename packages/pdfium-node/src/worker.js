import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ErrorCodes, PdfiumNodeError } from "./errors.js";

const workerPath = fileURLToPath(new URL("./worker-child.js", import.meta.url));

export function renderInWorker(pdf, options, workerOptions = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(workerOptions.workerPath ?? workerPath, {
      execArgv: getWorkerExecArgv(),
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });

    const deadline = Date.now() + options.timeoutMs;
    let completed = false;
    let exitState = null;

    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      settleAfterExit(reject, timeoutError());
    }, options.timeoutMs);

    workerOptions.onSpawn?.(child);

    child.on("message", (message) => {
      if (message?.type === "success") {
        settle(resolve, message.result);
        return;
      }

      if (message?.type === "error") {
        settle(reject, rehydrateError(message.error));
      }
    });

    child.on("error", (error) => {
      settle(
        reject,
        new PdfiumNodeError(ErrorCodes.WorkerCrashed, "Render worker failed to start.", {
          cause: error.code,
        })
      );
    });

    child.on("exit", (code, signal) => {
      exitState = { code, signal };

      if (completed) {
        return;
      }

      if (signal === "SIGKILL" && Date.now() >= deadline) {
        settle(reject, timeoutError());
        return;
      }

      settle(
        reject,
        new PdfiumNodeError(ErrorCodes.WorkerCrashed, "Render worker exited before completing.", {
          code,
          signal,
        })
      );
    });

    child.send({
      type: "render",
      pdf,
      options,
      deadline,
      parentPid: process.pid,
    });

    function timeoutError() {
      return new PdfiumNodeError(
        ErrorCodes.RenderTimeout,
        `PDF render timed out after ${options.timeoutMs}ms.`,
        { timeoutMs: options.timeoutMs }
      );
    }

    function settle(callback, value) {
      if (completed) {
        return;
      }

      completed = true;
      clearTimeout(timeout);
      if (child.connected) {
        child.disconnect();
      }
      callback(value);
    }

    function settleAfterExit(callback, value) {
      if (completed) {
        return;
      }

      completed = true;
      clearTimeout(timeout);
      if (child.connected) {
        child.disconnect();
      }

      if (exitState) {
        callback(value);
        return;
      }

      child.once("exit", () => {
        callback(value);
      });
    }
  });
}

function getWorkerExecArgv() {
  const execArgv = [];
  const optionsWithValue = new Set([
    "--eval",
    "-e",
    "--input-type",
    "--print",
    "-p",
  ]);

  for (let index = 0; index < process.execArgv.length; index += 1) {
    const arg = process.execArgv[index];

    if (optionsWithValue.has(arg)) {
      index += 1;
      continue;
    }

    if (
      arg.startsWith("--eval=") ||
      arg.startsWith("--input-type=") ||
      arg.startsWith("--print=")
    ) {
      continue;
    }

    execArgv.push(arg);
  }

  return execArgv;
}

function rehydrateError(error) {
  if (error?.code) {
    return new PdfiumNodeError(error.code, error.message ?? "PDFium worker error.", {
      ...error.metadata,
    });
  }

  return new PdfiumNodeError(ErrorCodes.WorkerCrashed, "Render worker failed.");
}
