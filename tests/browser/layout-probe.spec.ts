import { test, expect } from '@playwright/test';
import { layoutProblems } from './layout-probe';
const page_ = (body: string) => `<!doctype html><style>*{box-sizing:border-box}body{margin:0;font:16px/1.5 Arial}main{padding:20px}.c{border:1px solid #333;padding:16px;width:200px}.b{border:1px solid #333;height:48px;padding:0 20px}</style><main>${body}</main>`;
// The ruler itself: each planted defect is reported, and a clean page reports nothing.
const cases: [string, string, RegExp | null][] = [
  ['limpa', '<div class="c">Um</div><div class="c" style="margin-top:12px">Dois</div><p>Texto <a href="#">com link</a> normal.</p><button class="b">Salvar</button>', null],
  ['cartões colados', '<div class="c">Um</div><div class="c" style="margin-top:2px">Dois</div>', /colados \(2px\)/],
  ['botões lado a lado', '<div style="display:flex"><button class="b">Sim</button><button class="b">Não</button></div>', /colados \(0px\)/],
  ['um em cima do outro', '<div class="c">Um</div><div class="c" style="margin-top:-20px">Dois</div>', /um em cima do outro \(20px\)/],
  ['texto colado no botão', '<p style="margin:0">Aviso importante</p><button class="b" style="display:block;margin-top:-3px">Salvar</button>', /colados|em cima/],
  ['texto na borda', '<div class="c" style="padding:0">Encosta</div>', /encosta na borda/],
  ['texto cortado', '<div class="c" style="overflow:hidden;white-space:nowrap">Um texto muito comprido que não cabe aqui dentro</div>', /texto cortado/],
  ['fora da tela', '<div class="c" style="width:600px">Largo</div>', /passa da tela|rolagem lateral/],
  ['número quebrado', '<div class="c" style="width:58px;overflow-wrap:anywhere;font-size:30px">19</div>', /palavra quebrada "19"/],
  ['toque pequeno', '<button class="b" style="height:30px">Ok</button>', /toque pequeno/],
  ['atrás do menu', '<div style="height:900px"></div><button class="b">Fim</button><nav style="position:fixed;bottom:0;left:0;right:0;height:120px;background:#ccc">Menu</nav>', /atrás do menu/],
];
for (const [name, body, expected] of cases) test(`medidor: ${name}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 }); await page.setContent(page_(body)); const found = await layoutProblems(page);
  if (expected) expect(found.join('\n')).toMatch(expected); else expect(found).toEqual([]);
});