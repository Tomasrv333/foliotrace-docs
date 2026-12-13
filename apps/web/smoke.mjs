// Web smoke test against the running web server, API and simulated OIDC issuer.
// Needs the accounts written by apps/api/e2e/h1.mjs (out/h1-fixture.json).
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const WEB = "http://127.0.0.1:3000";
const fixture = JSON.parse(readFileSync(process.env.FOLIO_FIXTURE ?? "../../out/h1-fixture.json", "utf8"));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM });

async function signIn(width, email) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  await page.goto(`${WEB}/api/app/auth/login?returnUrl=%2F&login_hint=${encodeURIComponent(email)}`);
  await page.waitForURL(WEB + "/");
  return { context, page };
}
const noOverflow = (page) => page.evaluate(() => document.body.scrollWidth <= innerWidth);

try {
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(WEB + "/parametros");
    await page.waitForURL(/\/ingresar\?volver=%2Fparametros/);
    await page.getByRole("heading", { name: "Entrar a FolioTrace" }).waitFor();
    assert.equal(
      await page.getByRole("link", { name: "Continuar con Google" }).getAttribute("href"),
      "/api/app/auth/login?returnUrl=%2Fparametros",
    );
    await context.close();
    console.log("OK sin sesión");
  }
  for (const width of [390, 1024, 1440]) {
    const { context, page } = await signIn(width, fixture.owner);
    const button = (name) => page.getByRole("button", { name, exact: true });
    for (const route of ["", "carpetas", "actividad", "miembros", "fuentes", "catalogos", "parametros", "auditoria"]) {
      const response = await page.goto(`${WEB}/${route}`);
      assert.equal(response.status(), 200);
      await page.locator(".content h1").waitFor();
      assert(await noOverflow(page), `overflow ${route} ${width}`);
      if (!route) {
        await page.getByRole("searchbox").fill("¿Qué plazo tengo para registrar gastos?");
        await page.keyboard.press("Enter");
        const hit = page.getByRole("button", { name: /^\[1\] Política de gastos · v2 · p\. 1/ });
        await hit.click();
        await page.getByRole("dialog").locator("mark").getByText(/15 días/).waitFor();
        assert.match(
          await page.getByRole("link", { name: /Abrir el PDF/ }).getAttribute("href"),
          new RegExp(`^/api/app/spaces/${fixture.norte}/documents/.+/file#page=1$`),
        );
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(await hit.evaluate((el) => el === document.activeElement), "focus returns to the citation");
        if (width < 950) await button("Chat").click();
        await button("[1]").click();
        await page.locator("mark").getByText(/15 días/).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(await button("[1]").evaluate((el) => el === document.activeElement));
        if (width < 950) await button("Cerrar").click();
      }
      if (route === "miembros") assert(await page.getByRole("button", { name: "Invitar" }).isVisible());
      if (route === "parametros") assert(await page.getByRole("spinbutton", { name: "Fragmentos recuperados" }).isEnabled());
      if (width < 950) {
        await button("Chat").click();
        await page.locator("section").waitFor();
        assert.equal((await page.locator("section").boundingBox()).width, width);
        await button("Cerrar").click();
        await button("Menú").click();
        await page.locator("aside").waitFor();
      } else assert(await page.locator("section").isVisible());
      assert.equal(await page.locator("a[aria-current]").getAttribute("href"), "/" + route);
      if (width < 950) await button("Cerrar").click();
    }
    await context.close();
    console.log("OK propietario", width);
  }
  {
    const { context, page } = await signIn(1440, fixture.reader);
    const nav = page.locator("nav");
    await nav.getByRole("link", { name: "Biblioteca" }).waitFor();
    await page.locator(".record").first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Subir archivo" }).count(), 0, "reader cannot upload");
    assert.equal(await page.getByRole("button", { name: /nueva revisión/ }).count(), 0);
    for (const hidden of ["Miembros", "Parámetros", "Auditoría"])
      assert.equal(await nav.getByRole("link", { name: hidden }).count(), 0, hidden);
    await page.goto(WEB + "/parametros");
    await page.getByRole("status").getByText(/no incluye esta sección/).waitFor();
    await page.goto(WEB + "/catalogos");
    await page.getByText(/Solo lectura/).waitFor();
    assert.equal(await page.getByRole("button", { name: /Añadir/ }).count(), 0);
    await page.getByRole("button", { name: "Cerrar sesión" }).click();
    await page.waitForURL(/\/ingresar/);
    await page.goto(WEB + "/");
    await page.waitForURL(/\/ingresar/);
    await context.close();
    console.log("OK lector y cierre de sesión");
  }
  {
    const { context, page } = await signIn(1440, fixture.outsider);
    await page.getByRole("heading", { name: "Sin espacios disponibles" }).waitFor();
    await context.close();
    console.log("OK cuenta sin invitación");
  }
  {
    // H2.1: upload through the library, wait for the worker, then re-upload the same bytes.
    const { context, page } = await signIn(1024, fixture.owner);
    const notice = page.locator(".notice");
    const bytes = Buffer.concat([readFileSync("../../evals/v2.pdf"), Buffer.from("\n% smoke\n")]);
    const file = { name: "Reglamento de viajes.pdf", mimeType: "application/pdf", buffer: bytes };
    await page.getByRole("button", { name: "Subir archivo" }).waitFor();
    await page.locator('input[type="file"]').setInputFiles({ ...file, name: "notas.pdf", buffer: Buffer.from("no es un pdf") });
    await page.getByRole("alert").getByText(/no corresponde a su extensión/).waitFor();
    await page.locator('input[type="file"]').setInputFiles(file);
    await notice.getByText(/está lista como v1/).waitFor({ timeout: 60000 });
    const row = page.locator(".record", { hasText: "Reglamento de viajes" });
    await row.waitFor();
    assert.equal(await row.locator(".state").count(), 0, "no state shown once ready");
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("button", { name: "Subir nueva revisión de Reglamento de viajes" }).click(),
    ]);
    await chooser.setFiles(file);
    await notice.getByText(/No se creó otra versión/).waitFor();
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/biblioteca-carga.png` });
    await context.close();
    console.log("OK carga de PDF y reimportación sin duplicar");
  }
  {
    // H2.2: an image and a workbook through the library; their citations open the region and the range.
    const { context, page } = await signIn(1024, fixture.owner);
    const notice = page.locator(".notice");
    const input = page.locator('input[type="file"]');
    await page.getByRole("button", { name: "Subir archivo" }).waitFor();
    await input.setInputFiles({ name: "Recibo de caja.png", mimeType: "image/png", buffer: readFileSync("../../evals/h2.2/recibo.png") });
    await notice.getByText(/«Recibo de caja.png» está lista como v1/).waitFor({ timeout: 120000 });
    await input.setInputFiles({
      name: "Costos del trimestre.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: readFileSync("../../evals/h2.2/costos.xlsx"),
    });
    await notice.getByText(/«Costos del trimestre.xlsx» está lista como v1/).waitFor({ timeout: 120000 });
    const row = page.locator(".record", { hasText: "Costos del trimestre" });
    assert.equal(await row.locator(".format").getAttribute("data-kind"), "XLSX");

    await page.getByRole("searchbox").fill("¿Cuál es el total pagado en el recibo?");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /^\[\d\] Recibo de caja · v1 · p\. 1/ }).first().click();
    const dialog = page.getByRole("dialog");
    const image = dialog.locator(".shot img");
    await image.waitFor();
    await page.waitForFunction(() => document.querySelector("dialog .shot img")?.naturalWidth > 0);
    const region = await dialog.getByRole("img", { name: /Región citada/ }).boundingBox();
    const box = await image.boundingBox();
    assert(region.width > 20 && region.x >= box.x && region.x + region.width <= box.x + box.width + 1, "region drawn on the image");
    await dialog.getByText(/Texto reconocido por OCR/).waitFor();
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/cita-imagen.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    await page.getByRole("searchbox").fill("¿Cuánto costó la papelería en enero?");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /Costos del trimestre · v1 · Costos!B5:D5/ }).click();
    await dialog.getByRole("table", { name: "Celdas citadas Costos!B5:D5" }).getByText("Papelería").waitFor();
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/cita-hoja.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await context.close();
    console.log("OK imagen y hoja de cálculo con su evidencia");
  }
} finally {
  await browser.close();
}
