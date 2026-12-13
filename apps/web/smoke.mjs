import {chromium} from 'playwright';
import assert from 'node:assert/strict';

const browser = await chromium.launch({executablePath:process.env.CHROMIUM});
try {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({viewport:{width,height:900}});
    page.setDefaultTimeout(15000);
    const button = name => page.getByRole('button',{name,exact:true});
    for (const route of ['', 'fuentes','catalogos','parametros','carpetas','actividad']) {
      const response = await page.goto('http://127.0.0.1:3000/'+route);
      assert.equal(response.status(),200);
      await page.locator('h1').waitFor();
      assert(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
      if(!route){
        await page.getByRole('searchbox').fill('gastos');
        await page.getByText('Documentos (1)').waitFor();
      }
      if(width<950){
        await button('Chat').click();
        await page.locator('section').waitFor();
        assert.equal((await page.locator('section').boundingBox()).width,width);
        await button('Cerrar').click();
        await button('Menú').click();
        await page.locator('aside').waitFor();
      } else assert(await page.locator('section').isVisible());
      assert.equal(await page.locator('a[aria-current]').getAttribute('href'),'/'+route);
    }
    console.log('OK',width);
    await page.close();
  }
} finally { await browser.close(); }
