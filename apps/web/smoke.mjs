// Web smoke test against the running web server, API and simulated OIDC issuer.
// Needs the accounts written by apps/api/e2e/h1.mjs (out/h1-fixture.json).
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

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
    for (const route of ["", "carpetas", "actividad", "miembros", "fuentes", "catalogos", "parametros", "auditoria", "integraciones", "papelera", "indice", "evaluacion", "operacion"]) {
      const response = await page.goto(`${WEB}/${route}`);
      assert.equal(response.status(), 200);
      await page.locator(".content h1").waitFor();
      assert(await noOverflow(page), `overflow ${route} ${width}`);
      if (route === "indice") {
        // R1: active model, the other configured model and an action that needs a choice.
        await page.getByText("folio-lexical-hash-v1", { exact: true }).first().waitFor();
        await page.getByRole("radio", { name: /folio-lexical-hash-v1-512/ }).waitFor();
        assert(await button("Preparar índice").isDisabled(), "a model must be chosen first");
        if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/indice-${width}.png`, fullPage: true });
      }
      if (route === "operacion") {
        // O2: tiles, one chart per measure with its table view, and the window switch.
        await page.getByText("Importaciones listas").waitFor();
        assert.equal(await page.locator(".op-chart").count(), 3);
        await page.getByText("Por día", { exact: false }).waitFor();
        await button("30 días").click();
        await page.waitForFunction(() => document.querySelectorAll(".op-table tbody tr").length >= 30);
        assert(await noOverflow(page), `overflow operacion 30 ${width}`);
        await button("24 horas").click();
        await page.getByText("Por hora", { exact: false }).waitFor();
        if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/operacion-${width}.png`, fullPage: true });
      }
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
        // H4: the assistant answers over SSE with a citation that opens its evidence.
        if (width < 950) await button("Chat").click();
        const chat = page.getByRole("region", { name: "Asistente" });
        await chat.getByRole("button", { name: "Nueva conversación" }).click().catch(() => {});
        await chat.getByRole("textbox", { name: "Pregunta o instrucción" }).fill("¿Qué plazo tengo para registrar gastos?");
        await chat.getByRole("button", { name: "Enviar" }).click();
        const source = chat.getByRole("button", { name: /\[1\].*Política de gastos/ });
        await source.waitFor({ timeout: 120000 });
        await chat.locator(".scope-label").getByText("Toda la biblioteca").first().waitFor();
        await source.click();
        await page.getByRole("dialog").locator("mark").getByText(/15 días/).waitFor();
        await page.getByRole("dialog").getByText(/Frase verificada/).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("dialog").waitFor({ state: "hidden" });
        assert(await source.evaluate((el) => el === document.activeElement), "focus returns to the chat citation");
        assert(await noOverflow(page), `overflow chat ${width}`);
        // R2: the retrieval behind the answer and a verdict that becomes an evaluation case.
        const answer = chat.locator("article.answer").last();
        await answer.getByRole("button", { name: "Recuperación" }).click();
        const trace = answer.getByRole("region", { name: "Recuperación de la respuesta" });
        await trace.getByText("Citado").first().waitFor();
        // Settings the answer ran with: candidates, embedding model, floor and top K.
        const settings = await trace.locator(".note").first().innerText();
        assert.match(settings, /^\d+ candidatos · .+ · piso \d+,\d{3} · top K \d+/, settings);
        await answer.getByRole("button", { name: "Correcta", exact: true }).click();
        await answer.getByText(/Marcada como correcta/).waitFor();
        assert.equal(await answer.getByRole("button", { name: "Correcta", exact: true }).getAttribute("aria-pressed"), "true");
        assert(await noOverflow(page), `overflow trace ${width}`);
        if (process.env.FOLIO_SHOTS) await chat.screenshot({ path: `${process.env.FOLIO_SHOTS}/traza-${width}.png` });
        if (width === 1440) {
          // An action that needs confirmation, on the document chosen as scope.
          const put = await page.request.put(`${WEB}/api/app/spaces/${fixture.norte}/catalogs/tags/gastos`, {
            headers: { origin: WEB }, data: { label: "Gastos" },
          });
          assert.equal(put.status(), 200);
          await chat.getByRole("combobox", { name: "Alcance de la consulta" }).selectOption({ label: "Política de gastos" });
          await chat.getByText(/Alcance: Política de gastos/).waitFor();
          await chat.getByRole("textbox", { name: "Pregunta o instrucción" }).fill("Etiqueta este documento como Gastos");
          await chat.getByRole("button", { name: "Enviar" }).click();
          const card = chat.getByRole("group", { name: /Pendiente de confirmación/ });
          await card.waitFor({ timeout: 60000 });
          await card.getByRole("button", { name: "Confirmar" }).click();
          await chat.getByRole("group", { name: /Aplicada/ }).waitFor();
          await chat.getByRole("textbox", { name: "Pregunta o instrucción" }).fill("Elimina este documento");
          await chat.getByRole("button", { name: "Enviar" }).click();
          await chat.getByRole("group", { name: /Denegada/ }).getByText(/Administración/).waitFor({ timeout: 60000 });
          await page.reload();
          await page.locator(".record").first().waitFor();
          await page.getByText("#gastos").waitFor();
          // The conversation survives the reload.
          await page.getByRole("region", { name: "Asistente" }).getByRole("group", { name: /Aplicada/ }).waitFor();
        }
        if (width < 950) await button("Cerrar").click();
      }
      if (route === "evaluacion") {
        // R2: the verdicts given in the chat above, as evaluation cases with their trace.
        const item = page.getByRole("button", { name: /¿Qué plazo tengo para registrar gastos\?.*Respondida bien/ }).first();
        await item.click();
        await page.getByRole("region", { name: "Recuperación de la respuesta" }).getByText("Citado").first().waitFor();
        assert.match(await page.getByRole("link", { name: /Descargar casos/ }).getAttribute("href"), /evals\/cases\?format=jsonl/);
        if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/evaluacion-${width}.png`, fullPage: true });
      }
      if (route === "miembros") assert(await page.getByRole("button", { name: "Invitar" }).isVisible());
      if (route === "parametros") assert(await page.getByRole("spinbutton", { name: "Fragmentos recuperados" }).isEnabled());
      if (width < 950) {
        await button("Chat").click();
        await page.locator("section").waitFor();
        // The panel slides in: measure it once its entrance animation has finished.
        await page.locator("section").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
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
    assert.equal(await page.getByRole("button", { name: /a la papelera/ }).count(), 0, "reader cannot retire");
    for (const hidden of ["Miembros", "Parámetros", "Auditoría", "Papelera", "Índice", "Evaluación"])
      assert.equal(await nav.getByRole("link", { name: hidden }).count(), 0, hidden);
    // U2: a reader compares the two revisions and jumps to the changed region in each one.
    await page.getByRole("link", { name: "Comparar revisiones de Política de gastos" }).click();
    await page.waitForURL(/\/comparar\?documento=/);
    const changes = page.getByRole("region", { name: /Cambios de v1 a v2/ });
    await changes.locator(".hunk").first().waitFor();
    await changes.getByRole("status").getByText(/cambios? de v1 a v2/).waitFor();
    const plazo = changes.locator(".hunk", { has: page.locator("ins", { hasText: "15" }) });
    assert.equal(await plazo.locator("del").first().innerText(), "10");
    await plazo.getByRole("button", { name: /^Ver en v2 · p\. 1/ }).click();
    const region = page.getByRole("dialog");
    await region.getByText(/15 días/).waitFor();
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/comparar-region.png` });
    await page.keyboard.press("Escape");
    await region.waitFor({ state: "hidden" });
    assert(await plazo.getByRole("button", { name: /^Ver en v2/ }).evaluate((b) => b === document.activeElement), "focus returns to the jump");
    await page.getByRole("button", { name: "Intercambiar revisiones" }).click();
    await page.getByRole("region", { name: /Cambios de v2 a v1/ }).locator("del", { hasText: "15" }).first().waitFor();
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/comparar-1440.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.getByRole("region", { name: /Cambios de v2 a v1/ }).locator(".hunk").first().waitFor();
    assert(await noOverflow(page), "compare at 390 px");
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/comparar-390.png`, fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(WEB + "/");
    await page.locator(".record").first().waitFor();
    await page.goto(WEB + "/parametros");
    await page.getByRole("status").getByText(/no incluye esta sección/).waitFor();
    await page.goto(WEB + "/catalogos");
    await page.getByText(/Solo lectura/).waitFor();
    assert.equal(await page.getByRole("button", { name: /Añadir/ }).count(), 0);
    // U1: a reader browses folders and activity but cannot create folders, move or retry.
    await page.goto(WEB + "/carpetas");
    await page.locator(".folder-node").first().waitFor();
    assert.equal(await page.locator("main").getByRole("checkbox").count(), 0, "reader cannot move");
    assert.equal(await page.getByRole("button", { name: "Crear" }).count(), 0, "reader cannot create folders");
    await page.goto(WEB + "/actividad");
    await page.getByRole("group", { name: "Filtrar por estado" }).waitFor();
    assert.equal(await page.getByRole("button", { name: /^Reintentar/ }).count(), 0);
    await page.getByRole("button", { name: "Cuenta y espacios" }).click();
    await page.getByRole("menuitem", { name: "Cerrar sesión" }).click();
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
    await page.locator('main input[type="file"]').setInputFiles({ ...file, name: "notas.pdf", buffer: Buffer.from("no es un pdf") });
    await page.getByRole("alert").getByText(/no corresponde a su extensión/).waitFor();
    await page.locator('main input[type="file"]').setInputFiles(file);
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
    // U1: the upload appears in Actividad; a folder is created, a document moved into it and counted.
    const { context, page } = await signIn(1024, fixture.owner);
    await page.goto(WEB + "/actividad");
    const job = page.locator(".job", { hasText: "Reglamento de viajes" }).first();
    await job.getByText("Lista", { exact: true }).waitFor();
    await page.getByRole("button", { name: /^Lista/ }).click();
    await page.getByRole("button", { name: /^Lista/, pressed: true }).waitFor();
    assert.equal(await page.locator('.job:not([data-state="done"])').count(), 0, "filter by state");
    assert(await noOverflow(page));
    await page.goto(WEB + "/carpetas");
    await page.getByPlaceholder("Nueva carpeta").fill("Viajes");
    await page.getByRole("button", { name: "Crear" }).click();
    const notice = page.locator(".notice");
    await notice.getByText(/Carpeta «Viajes» creada/).waitFor();
    await page.getByRole("checkbox", { name: "Seleccionar Reglamento de viajes" }).check();
    await page.getByRole("combobox", { name: "Carpeta de destino" }).selectOption({ label: "Viajes" });
    await page.getByRole("button", { name: "Mover", exact: true }).click();
    await notice.getByText(/Se movió 1 documento a «Viajes»/).waitFor();
    const node = page.locator(".folder-node", { hasText: "Viajes" });
    // The tree refreshes after the move notice: wait for the new count instead of reading it once.
    await node.locator("small").getByText("1", { exact: true }).waitFor();
    await node.click();
    await page.getByRole("region", { name: "Viajes" }).locator(".folder-doc", { hasText: "Reglamento de viajes" }).waitFor();
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/carpetas.png` });
    await context.close();
    console.log("OK carpetas y actividad");
  }
  {
    // Papelera: retirar con deshacer, restaurar desde la papelera y eliminar definitivamente con confirmación.
    const { context, page } = await signIn(1024, fixture.owner);
    const name = "Reglamento de viajes";
    const row = page.locator(".record", { hasText: name });
    const retire = page.getByRole("button", { name: `Mover ${name} a la papelera` });
    await retire.click();
    const trashed = page.locator(".notice.trashed");
    await trashed.getByText(/está en la papelera/).waitFor();
    await row.waitFor({ state: "detached" });
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/papelera-deshacer.png` });
    await trashed.getByRole("button", { name: "Deshacer" }).click();
    await page.locator(".notice").getByText(/volvió a la biblioteca/).waitFor();
    await row.waitFor();

    await retire.click();
    await row.waitFor({ state: "detached" });
    await page.getByRole("link", { name: "Papelera" }).first().click();
    await page.waitForURL(WEB + "/papelera");
    const item = page.locator(".trash-list .record", { hasText: name });
    await item.getByText(/se borra en 29 días|se borra en 30 días/).waitFor();
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/papelera.png` });
    await page.getByRole("button", { name: `Restaurar ${name}` }).click();
    await page.getByRole("status").getByText(/volvió a la biblioteca/).waitFor();
    await item.waitFor({ state: "detached" });
    await page.goto(WEB + "/");
    await row.waitFor();

    await retire.click();
    await row.waitFor({ state: "detached" });
    await page.goto(WEB + "/papelera");
    const purge = page.getByRole("button", { name: `Eliminar definitivamente ${name}` });
    await purge.click();
    const dialog = page.getByRole("dialog", { name: "Eliminar definitivamente" });
    await dialog.getByText(/no se puede deshacer/).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await purge.evaluate((el) => el === document.activeElement), "focus returns to the trigger");
    await purge.click();
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/papelera-confirmar.png` });
    await dialog.getByRole("button", { name: "Eliminar definitivamente" }).click();
    await page.getByRole("status").getByText(/se eliminó definitivamente/).waitFor();
    await page.getByText("La papelera está vacía.").waitFor();
    await page.setViewportSize({ width: 390, height: 900 });
    assert(await noOverflow(page), "trash at 390 px");
    await context.close();
    console.log("OK papelera: deshacer, restaurar y eliminar definitivamente");
  }
  {
    // H2.2: an image and a workbook through the library; their citations open the region and the range.
    const { context, page } = await signIn(1024, fixture.owner);
    const notice = page.locator(".notice");
    const input = page.locator('main input[type="file"]');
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

    const question = "¿Cuánto costó la papelería en enero?";
    await page.getByRole("searchbox").fill(question);
    await page.getByRole("searchbox").press("Enter");
    // The results of this question, not of the previous one, before looking for the range.
    const evidence = page.locator(`.evidence[data-query="${question}"]`);
    await evidence.waitFor({ timeout: 60000 });
    const cell = evidence.getByRole("button", { name: /Costos del trimestre · v1 · Costos!B5:D5/ });
    if (!(await cell.count())) throw new Error("B5:D5 missing from: " + (await evidence.innerText()));
    await cell.click();
    await dialog.getByRole("table", { name: "Celdas citadas Costos!B5:D5" }).getByText("Papelería").waitFor();
    assert(await noOverflow(page));
    if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/cita-hoja.png` });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await context.close();
    console.log("OK imagen y hoja de cálculo con su evidencia");
  }
  {
    // H2.3: connect Drive (simulated consent and picker) and a local folder, import from both and
    // filter the library by origin. Needs infra/drive-dev.mjs and the API's Folio__Drive__* settings.
    const root = resolve(process.env.FOLIO_LOCAL_ROOT ?? "../../var/carpeta");
    const folder = `smoke-${Date.now()}`;
    mkdirSync(join(root, folder), { recursive: true });
    copyFileSync("../../evals/h2.2/costos.xlsx", join(root, folder, "Gastos del trimestre.xlsx"));
    const { context, page } = await signIn(1440, fixture.owner);
    try {
      await page.goto(WEB + "/fuentes");
      await page.getByRole("heading", { name: "Fuentes" }).waitFor();
      const add = page.getByRole("form", { name: "Nueva conexión" });
      await add.getByLabel("Tipo de fuente").selectOption("local-folder");
      await add.getByLabel("Carpeta autorizada").selectOption("compartida");
      await add.getByLabel("Nombre de la conexión").fill("Carpeta compartida");
      await add.getByRole("button", { name: "Conectar" }).click();
      await page.getByRole("group", { name: "Carpeta compartida" }).getByText("Activa").waitFor();
      await add.getByLabel("Tipo de fuente").selectOption("google-drive");
      await add.getByLabel("Nombre de la conexión").fill("Drive de Norte");
      await add.getByRole("button", { name: "Conectar" }).click();
      const drive = page.getByRole("group", { name: "Drive de Norte" });
      await drive.getByText("Requiere autorización").waitFor();
      await drive.getByRole("button", { name: "Autorizar" }).click();
      await page.getByLabel("Cuenta de Google").fill("drive.smoke@norte.example");
      await page.getByRole("button", { name: "Permitir" }).click();
      await page.waitForURL(WEB + "/fuentes");
      await page.getByRole("status").getByText(/quedó autorizado/).waitFor();
      await drive.getByText("drive.smoke@norte.example", { exact: false }).waitFor();
      assert(await noOverflow(page));
      if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/fuentes.png`, fullPage: true });

      await page.goto(WEB + "/");
      const notice = page.locator(".notice");
      await page.getByRole("button", { name: "Importar", exact: true }).click();
      let dialog = page.getByRole("dialog", { name: "Importar desde una fuente" });
      await dialog.getByRole("radio", { name: /Drive de Norte/ }).check();
      await dialog.getByRole("button", { name: "Elegir archivos en Google Drive" }).click();
      const picker = dialog.frameLocator('iframe[title^="Selector de Google Drive"]');
      await picker.getByLabel(/Contrato de servicios/).check();
      await picker.getByRole("button", { name: "Seleccionar" }).click();
      await dialog.getByRole("region", { name: "Destino de la importación" }).getByText(/«Contrato de servicios» →/).waitFor();
      if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/importar-destino.png` });
      await dialog.getByRole("button", { name: "Importar copia" }).click();
      await notice.getByText(/«Contrato de servicios» está lista como v1/).waitFor({ timeout: 120000 });

      await page.getByRole("button", { name: "Importar", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "Importar desde una fuente" });
      await dialog.getByRole("radio", { name: /Carpeta compartida/ }).check();
      await dialog.getByRole("button", { name: folder }).click();
      await dialog.getByLabel(/Gastos del trimestre.xlsx/).check();
      await dialog.getByRole("button", { name: "Importar copia" }).click();
      await notice.getByText(/«Gastos del trimestre.xlsx» está lista como v1/).waitFor({ timeout: 120000 });

      const contract = page.locator(".record", { hasText: "Contrato de servicios" });
      await contract.locator(".source").getByText("Drive de Norte").waitFor();
      await page.locator(".record", { hasText: "Gastos del trimestre" }).locator(".source").getByText("Carpeta compartida").waitFor();
      assert(await page.locator(".record .source", { hasText: "Biblioteca propia" }).count() > 0, "own library rows");
      assert(await noOverflow(page));
      if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/biblioteca-fuentes.png`, fullPage: true });

      await page.getByLabel("Fuente", { exact: true }).selectOption({ label: "Drive de Norte" });
      await page.locator(".record").first().waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".record").length === 1);
      await page.getByRole("searchbox").fill("¿Cuál es el plazo de pago de las facturas?");
      await page.keyboard.press("Enter");
      const hit = page.getByRole("button", { name: /^\[1\] Contrato de servicios · v1 · p\. 1/ });
      await hit.getByText("Drive de Norte").waitFor();
      await hit.click();
      const cite = page.getByRole("dialog");
      await cite.getByText(/Drive de Norte · v1 · revisión de origen version:1/).waitFor();
      assert.match(await cite.getByRole("link", { name: /Abrir el original en Google Drive/ }).getAttribute("href"), /\/file\/d\//);
      if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/cita-drive.png` });
      await page.keyboard.press("Escape");
      await cite.waitFor({ state: "hidden" });
      await page.setViewportSize({ width: 390, height: 900 });
      await page.getByLabel("Fuente", { exact: true }).selectOption("");
      await page.waitForFunction(() => document.querySelectorAll(".record").length > 1);
      assert(await noOverflow(page), "library with origins at 390 px");
      if (process.env.FOLIO_SHOTS) await page.screenshot({ path: `${process.env.FOLIO_SHOTS}/biblioteca-fuentes-390.png`, fullPage: true });
    } finally {
      await context.close();
      rmSync(join(root, folder), { recursive: true, force: true });
    }
    console.log("OK fuentes: Drive con selector, carpeta local y filtro por origen");
  }
} finally {
  await browser.close();
}
