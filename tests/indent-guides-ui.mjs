import { chromium, expect } from "@playwright/test";
import { openFixtureRoots } from "./project-tree-helper.mjs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "islet-guides-")),
);
const source =
  "def process(items):\n    if items:\n        for item in items:\n            print(item)\n\n        print('done')\n    return items\n\ndef tabs():\n\tif True:\n\t\tpass\n";
await fs.writeFile(path.join(root, "scope.py"), source);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.ISLET_CHROMIUM || chromium.executablePath(),
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/host/request", async (route) => {
  const { operation } = route.request().postDataJSON();
  if (operation === "settings.load")
    return route.fulfill({ json: { result: { theme: "light" } } });
  return route.continue();
});
try {
  await openFixtureRoots(page);
  await page.goto("http://127.0.0.1:1420/?root=" + encodeURIComponent(root));
  await page
    .locator(".tree-name")
    .getByText("scope.py", { exact: true })
    .click();
  await expect(
    page.locator(".cm-line").filter({ hasText: "print(item)" }),
  ).toHaveCSS("--islet-indent-width", "12ch");
  await expect(
    page.locator(".cm-line.cm-indent-guides").filter({ hasText: /^$/ }),
  ).toHaveCount(1);
  await expect(page.locator(".cm-line").filter({ hasText: "pass" })).toHaveCSS(
    "--islet-indent-width",
    "8ch",
  );
  await page.screenshot({
    path: process.env.ISLET_GUIDES_SCREENSHOT || "/tmp/islet-guides-light.png",
  });
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# edit");
  await expect(page.locator(".cm-content")).toContainText("# edit");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("combobox")
    .filter({ has: page.locator('option[value="dark"]') })
    .selectOption("dark");
  await page.getByRole("button", { name: "Close dialog" }).click();
  await page.screenshot({ path: "/tmp/islet-guides-dark.png" });
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(
    "PASS indentation guides: nesting, tabs, blank lines, editing, light and dark themes",
  );
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
