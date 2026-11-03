import { chromium, expect } from "@playwright/test";
import { openFixtureRoots } from "./project-tree-helper.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "islet-hidden-")),
);
await fs.mkdir(path.join(root, "nested"));
await fs.mkdir(path.join(root, ".git"));
await fs.mkdir(path.join(root, "node_modules"));
await fs.writeFile(path.join(root, ".env"), "EXAMPLE=fixture\n");
await fs.writeFile(path.join(root, "nested", ".config"), "fixture\n");
await fs.writeFile(path.join(root, "visible.txt"), "fixture\n");
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.ISLET_CHROMIUM || chromium.executablePath(),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
let preferences = { theme: "light" },
  listCalls = [];
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/host/request", async (route) => {
  const { operation, payload = {} } = route.request().postDataJSON();
  if (operation === "settings.load")
    return route.fulfill({ json: { result: preferences } });
  if (operation === "settings.save") {
    preferences = payload.value;
    return route.fulfill({ json: { result: true } });
  }
  if (operation === "fs.list") listCalls.push(payload);
  return route.continue();
});
const row = (name) => page.getByRole("treeitem", { name, exact: true });
try {
  await openFixtureRoots(page);
  await page.goto("http://127.0.0.1:1420/?root=" + encodeURIComponent(root));
  await expect(row("visible.txt")).toBeVisible();
  await row("nested").locator(".tree-chevron").click();
  await expect(row(".env")).toHaveCount(0);
  await expect(row(".config")).toHaveCount(0);
  const toggle = page.getByRole("button", { name: "Show hidden files" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(row(".env")).toBeVisible();
  await expect(row(".config")).toBeVisible();
  await expect(row(".git")).toBeVisible();
  await expect(row("node_modules")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => preferences.showHiddenFiles).toBe(true);
  if (
    !listCalls.some((call) => call.hidden && call.ignored && call.path === root)
  )
    throw Error("Expanded root was not reloaded with hidden files enabled");
  await page.screenshot({ path: "/tmp/islet-hidden-files.png" });
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(row(".env")).toBeVisible();
  await expect(row(".config")).toBeVisible();
  await toggle.click();
  await expect(row(".env")).toHaveCount(0);
  await expect(row(".config")).toHaveCount(0);
  await expect(row("nested")).toHaveAttribute("aria-expanded", "true");
  if (errors.length) throw Error(errors.join("\n"));
  console.log(
    "PASS hidden files: expanded folders, reload persistence, visibility toggle and ignored directories",
  );
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
