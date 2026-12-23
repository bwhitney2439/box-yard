import { defineConfig } from "vitest/config"

// The repo commits no tests (AGENTS.md): a test written to check a change runs with `npx vitest run <file>` and is
// deleted before the commit. UI tests opt into happy-dom with `// @vitest-environment happy-dom`.
export default defineConfig({
  test: {
    environment: "node",
    // DOM fixtures must never request assets from the live Box Yard on localhost:3000.
    environmentOptions: { happyDOM: {
      url: "http://boxyard.invalid",
      settings: {
        enableIframePageLoading: true,
        enableImageFileLoading: false,
        enableCSSFileLoading: false,
        disableJavaScriptFileLoading: true,
        handleDisabledFileLoadingAsSuccess: true,
        navigation: { disableMainFrameNavigation: true, disableChildFrameNavigation: true, disableChildPageNavigation: true },
      },
    } },
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
})
