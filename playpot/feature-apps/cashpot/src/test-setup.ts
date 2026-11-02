import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// jsdom exposes HTMLDialogElement but does not implement native modal methods.
// This shim only models visibility; focus trapping requires browser verification.
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: {
    configurable: true,
    value() {
      this.setAttribute("open", "");
    },
  },
  close: {
    configurable: true,
    value() {
      this.removeAttribute("open");
    },
  },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
