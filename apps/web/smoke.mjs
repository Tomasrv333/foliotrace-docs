import { chromium } from "playwright";
import assert from "node:assert/strict";

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });
try {
  for (const width of [390, 1024, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(30000);
    const button = (name) => page.getByRole("button", { name, exact: true });
    for (const route of [
      "",
      "fuentes",
      "catalogos",
      "parametros",
      "carpetas",
      "actividad",
    ]) {
      const response = await page.goto("http://127.0.0.1:3000/" + route);
      assert.equal(response.status(), 200);
      await page.locator("h1").waitFor();
      assert(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      );
      if (!route) {
        await page.getByRole("searchbox").fill("gastos");
        await page
          .locator(".heading")
          .getByText("2", { exact: true })
          .waitFor();
        await button("Favoritos").click();
        assert.equal(await page.locator(".record").count(), 1);
        await button("Favorito Política de gastos v2").click();
        await page.getByRole("status").waitFor();
        await button("Todos").click();
        await page.getByRole("searchbox").clear();
        await page
          .getByLabel("Fuente", { exact: true })
          .selectOption("Google Drive");
        await page.locator(".record").first().waitFor();
        assert.equal(await page.locator(".record").count(), 3);
        await page.locator(".file").first().click();
        await page.getByRole("dialog").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        if (width < 950) await button("Chat").click();
        await button("[1]").click();
        await page
          .locator("mark")
          .getByText(/15 días/)
          .waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(
          await button("[1]").evaluate((el) => el === document.activeElement),
        );
        if (width < 950) await button("Cerrar").click();
      }
      if (width < 950) {
        await button("Chat").click();
        await page.locator("section").waitFor();
        assert.equal(
          (await page.locator("section").boundingBox()).width,
          width,
        );
        await button("Cerrar").click();
        await button("Menú").click();
        await page.locator("aside").waitFor();
      } else assert(await page.locator("section").isVisible());
      assert.equal(
        await page.locator("a[aria-current]").getAttribute("href"),
        "/" + route,
      );
    }
    console.log("OK", width);
    await page.close();
  }
} finally {
  await browser.close();
}
