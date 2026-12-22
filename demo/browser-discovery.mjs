// Cross-platform discovery of an installed Chromium-based browser for the CDP
// demo scripts (browser-matrix.mjs, consumers-check.mjs, memory-probe.mjs).
//
// Override with CHROME_PATH (or EDGE_PATH) when a browser lives somewhere
// unusual or CI installed a specific build. On Linux the Chromium build that
// Playwright/CI provides is found through PATH (`google-chrome`, `chromium`, ...).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

function which(names) {
  const lookup = process.platform === "win32" ? "where" : "which";
  for (const name of names) {
    try {
      const output = execFileSync(lookup, [name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const first = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (first && existsSync(first)) {
        return first;
      }
    } catch {
      // not on PATH
    }
  }
  return null;
}

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

/**
 * Return every installed Chromium-based browser, Chrome first then Edge.
 * Each entry is `{ id: "chrome" | "edge", label, exe }`.
 * Set `DEMO_BROWSERS` (comma-separated ids, e.g. `chrome` or `chrome,edge`) to
 * restrict the list without changing the installed browsers.
 */
export function discoverBrowsers(env = process.env) {
  const platform = process.platform;
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const localAppData = env.LOCALAPPDATA ?? "";

  const chromePaths =
    platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          localAppData ? `${localAppData}\\Google\\Chrome\\Application\\chrome.exe` : "",
        ]
      : platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            home ? `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` : "",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/opt/google/chrome/chrome",
            "/snap/bin/chromium",
          ];

  const edgePaths =
    platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          localAppData ? `${localAppData}\\Microsoft\\Edge\\Application\\msedge.exe` : "",
        ]
      : platform === "darwin"
        ? [
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            home ? `${home}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge` : "",
          ]
        : [
            "/usr/bin/microsoft-edge",
            "/usr/bin/microsoft-edge-stable",
            "/opt/microsoft/msedge/msedge",
          ];

  const chrome =
    (env.CHROME_PATH && existsSync(env.CHROME_PATH) ? env.CHROME_PATH : null) ??
    firstExisting(chromePaths) ??
    which(
      platform === "win32"
        ? ["chrome.exe", "chrome"]
        : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"],
    );

  const edge =
    (env.EDGE_PATH && existsSync(env.EDGE_PATH) ? env.EDGE_PATH : null) ??
    firstExisting(edgePaths) ??
    which(platform === "win32" ? ["msedge.exe", "msedge"] : ["microsoft-edge", "microsoft-edge-stable"]);

  const browsers = [];
  if (chrome) {
    const isChromium = /chromium/i.test(chrome) && !/google-chrome/i.test(chrome);
    browsers.push({ id: "chrome", label: isChromium ? "Chromium" : "Chrome", exe: chrome });
  }
  if (edge && edge !== chrome) {
    browsers.push({ id: "edge", label: "Edge", exe: edge });
  }
  const wanted = (env.DEMO_BROWSERS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  return wanted.length ? browsers.filter((browser) => wanted.includes(browser.id)) : browsers;
}
