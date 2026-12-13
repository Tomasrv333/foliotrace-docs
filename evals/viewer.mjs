// H0.1 viewer acceptance: the highlight stays on the cited text at every zoom
// and rotation, and a v1 citation still opens v1 after v2 becomes active.
// Usage from the repository root, after the demo wrote out/:
//   node evals/viewer.mjs [out]
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(resolve("apps/web/package.json"));
const { chromium } = require("playwright");
const out = resolve(process.argv[2] ?? "out");
const shots = resolve(out, "shots");
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(pathToFileURL(resolve(out, "index.html")).href);
const data = await page.evaluate(() => window.FOLIO);

// Independent model of the transform: point (x, y) on the unrotated, scaled page.
function expected(region, size, zoom, rotate) {
  const [w, h] = size.map((v) => v * zoom);
  const map = ([x, y]) => ({ 0: [x, y], 90: [h - y, x], 180: [w - x, h - y], 270: [y, w - x] })[rotate];
  const [x0, y0, x1, y1] = region.map((v) => v * zoom);
  const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(map);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

async function darkShare(box) {
  await settle();
  await page.evaluate(() => (document.getElementById("mark").style.visibility = "hidden"));
  const png = (await page.screenshot({ clip: box })).toString("base64");
  await page.evaluate(() => (document.getElementById("mark").style.visibility = ""));
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = "data:image/png;base64," + b64;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 384) dark++;
    return dark / (px.length / 4);
  }, png);
}

const targets = [["cite-v1-0", "v1", 1], ["cite-v1-1", "v1", 2], ["cite-v2-0", "v2", 1], ["previous-0", "v1", 1]];
let checks = 0;
const shares = [];
const failures = [];
for (const [id, label, pageNo] of targets) {
  await page.click("#" + id);
  for (const zoom of [0.5, 1, 2]) {
    await page.click(`[data-zoom="${zoom}"]`);
    for (const rotate of [0, 90, 180, 270]) {
      await page.click(`[data-rotate="${rotate}"]`);
      await page.locator("#img").evaluate((img) => img.decode());
      const { cite, size, stage, mark, where } = await page.evaluate(() => {
        const r = (el) => el.getBoundingClientRect();
        const s = document.getElementById("stage");
        return {
          cite: s.dataset.citation, where: document.getElementById("where").textContent,
          stage: r(s).toJSON(), mark: r(document.getElementById("mark")).toJSON(),
          size: null,
        };
      });
      const step = id.startsWith("previous") ? null : data.steps.find((s) => s.import === label);
      const citation = step ? step.results[+id.split("-")[2]].citation : data.previous_citations_after_v2[0].citation;
      const want = expected(citation.region, data.pages[`${label}/${pageNo}`].size, zoom, rotate);
      const got = { x: mark.x - stage.x, y: mark.y - stage.y, width: mark.width, height: mark.height };
      const off = Math.max(...["x", "y", "width", "height"].map((k) => Math.abs(got[k] - want[k])));
      const share = await darkShare({ x: mark.x, y: mark.y, width: Math.max(1, mark.width), height: Math.max(1, mark.height) });
      checks++;
      shares.push(share);
      if (cite !== id || off > 1 || share < 0.04 || !where.includes(`${label} · p. ${pageNo}`))
        failures.push({ id, zoom, rotate, off, share, where });
    }
  }
  await page.click('[data-zoom="1"]');
  await page.click('[data-rotate="90"]');
  await settle();
  await page.screenshot({ path: resolve(shots, `${id}-z100-r90.png`) });
  await page.click('[data-rotate="0"]');
}

// The answer without evidence must not offer a citation.
const abstentions = await page.locator(".missing").count();
const missingButtons = await page.locator(".qa:has(.missing) button").count();
await page.setViewportSize({ width: 390, height: 844 });
await page.click("#cite-v2-0");
await page.screenshot({ path: resolve(shots, "mobile-390.png"), fullPage: true });
const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
await browser.close();

console.log(JSON.stringify({ checks, minDarkShare: Math.min(...shares).toFixed(3), failures, abstentions, missingButtons, overflow, errors }));
if (failures.length || abstentions !== 2 || missingButtons || overflow || errors.length) process.exit(1);
