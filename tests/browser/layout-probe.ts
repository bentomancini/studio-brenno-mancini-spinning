// Measures what a person sees on the screen: nothing on top of something else, nothing
// glued to its neighbour, no cut text, no small touch target, nothing under the bottom menu.
import type { Page } from '@playwright/test';

/** Phones and iPads, upright and lying down. */
export const DEVICES = [
  { name: 'celular pequeno', width: 320, height: 568 }, { name: 'android', width: 360, height: 740 }, { name: 'iphone', width: 390, height: 844 },
  { name: 'iphone grande', width: 430, height: 932 }, { name: 'celular deitado', width: 844, height: 390 }, { name: 'ipad mini', width: 744, height: 1133 },
  { name: 'ipad', width: 820, height: 1180 }, { name: 'ipad pro', width: 1024, height: 1366 }, { name: 'ipad mini deitado', width: 1133, height: 744 },
  { name: 'ipad deitado', width: 1180, height: 820 }, { name: 'ipad pro deitado', width: 1366, height: 1024 },
] as const;

/** Every layout problem of the current screen (or of the open dialog), in plain words. */
export function layoutProblems(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const GAP = 6; const found = new Set<string>(); const screenWidth = document.documentElement.clientWidth;
    // A phone shrinks the whole page when something is wider than the screen.
    if (innerWidth > screenWidth + 1) found.add(`a página encolhe: ${innerWidth} em vez de ${screenWidth}`);
    const dialog = document.querySelector('dialog[open]'); const root = dialog ?? document.body;
    type Box = { left: number; top: number; right: number; bottom: number };
    type Item = { element: Element; box: Box; kind: 'box' | 'text'; control: boolean; layer: Element | null };
    const label = (element: Element) => {
      const text = (element.getAttribute('aria-label') || (element as HTMLElement).innerText || (element as HTMLInputElement).value || element.id || '').replace(/\s+/g, ' ').trim().slice(0, 34);
      return `${element.tagName.toLowerCase()}.${String(element.getAttribute('class') ?? '').split(' ')[0].replace(/^.*module__\w+__/, '')}"${text}"`;
    };
    const alpha = (color: string) => { const values = color.match(/[\d.]+/g); return color === 'transparent' || !values ? 0 : values.length > 3 ? Number(values[3]) : 1; };
    const shown = (element: Element) => {
      if (!element.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
      const box = element.getBoundingClientRect(); return box.width > 2 && box.height > 2;
    };
    // Fixed/sticky bars float over the content on purpose: compared only with themselves.
    const layerOf = (element: Element) => { for (let at: Element | null = element; at && at !== root; at = at.parentElement) if (['fixed', 'sticky'].includes(getComputedStyle(at).position)) return at; return null; };
    const placed = (element: Element) => { for (let at: Element | null = element; at && at !== root; at = at.parentElement) if (getComputedStyle(at).position === 'absolute') return true; return false; };
    // The part of a box its scrolling/clipping ancestors let us see.
    const cut = (element: Element | null, box: Box): Box | null => {
      let { left, top, right, bottom } = box;
      for (let at = element; at && at !== root; at = at.parentElement) {
        const style = getComputedStyle(at); if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
        const edge = at.getBoundingClientRect(); left = Math.max(left, edge.left); right = Math.min(right, edge.right); top = Math.max(top, edge.top); bottom = Math.min(bottom, edge.bottom);
      }
      return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : null;
    };
    const items: Item[] = []; const CONTROL = 'button, a[href], input, select, textarea, summary';
    for (const element of root.querySelectorAll('*')) {
      if (innerWidth > screenWidth + 1) { const wide = element.getBoundingClientRect(); if (wide.right > screenWidth + 1 && !element.children.length && layerOf(element) === null) found.add(`alarga a página até ${Math.round(wide.right)}: ${label(element)}`); }
      if (element.closest('svg') || element.closest('.sr-only, .skip-link, next-route-announcer') || !shown(element) || placed(element)) continue;
      const style = getComputedStyle(element); const control = element.matches(CONTROL);
      const sides = ['Top', 'Right', 'Bottom', 'Left'].filter(side => parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0 && style.getPropertyValue(`border-${side.toLowerCase()}-style`) !== 'none' && alpha(style.getPropertyValue(`border-${side.toLowerCase()}-color`)) > .04).length;
      const painted = sides >= 3 || alpha(style.backgroundColor) > .04 || (style.backgroundImage !== 'none');
      const layer = layerOf(element);
      if ((painted || element.matches('input, select, textarea, img')) && !element.matches('main, body, html, dialog, tr, thead, tbody, th, td') && element.getAttribute('role') !== 'presentation') {
        const box = cut(element.parentElement, element.getBoundingClientRect()); if (box) items.push({ element, box, kind: 'box', control, layer });
      }
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        const rects = [...range.getClientRects()].filter(rect => rect.width > 1); if (!rects.length) continue;
        const whole = { left: Math.min(...rects.map(r => r.left)), top: Math.min(...rects.map(r => r.top)), right: Math.max(...rects.map(r => r.right)), bottom: Math.max(...rects.map(r => r.bottom)) };
        // Glyphs, not the empty room the font reserves above and below them.
        const spare = Math.max(0, (rects[0].height - parseFloat(style.fontSize)) / 2); whole.top += spare; whole.bottom -= spare;
        // A short word or number split in two lines ("1" above "9").
        for (const word of node.textContent.matchAll(/(?<=^|\s)[^\s@.·/-]{2,14}(?=\s|$)/g)) {
          const piece = document.createRange(); piece.setStart(node, word.index); piece.setEnd(node, word.index + word[0].length);
          if (new Set([...piece.getClientRects()].filter(rect => rect.width > 1).map(rect => Math.round(rect.top))).size > 1) found.add(`palavra quebrada "${word[0]}": ${label(element)}`);
        }
        const box = cut(element, whole); if (!box) continue; items.push({ element, box, kind: 'text', control, layer });
        if ((whole.right - box.right > 2 || box.left - whole.left > 2) && !element.closest('select, option')) found.add(`texto cortado: ${label(element)}`);
        if (whole.right > screenWidth + 1 || whole.left < -1) found.add(`fora da tela: ${label(element)}`);
      }
      if (control && !element.matches('input[type=hidden]') && !(style.display === 'inline')) {
        const target = element.matches('input[type=checkbox], input[type=radio]') ? element.closest('label') ?? element : element; const box = target.getBoundingClientRect();
        const reach = getComputedStyle(target, '::after'); const extra = reach.content !== 'none' && reach.position === 'absolute' ? Math.max(0, -parseFloat(reach.top) || 0) * 2 : 0;
        if (box.height + extra < 43.5) found.add(`toque pequeno (${Math.round(box.width)}x${Math.round(box.height)}): ${label(element)}`);
      }
      if (element.getBoundingClientRect().right > screenWidth + 1 && (cut(element.parentElement, element.getBoundingClientRect())?.right ?? 0) > screenWidth + 1) found.add(`passa da tela: ${label(element)}`);
    }
    // Text against the edge of the painted box that contains it.
    for (const text of items) {
      if (text.kind !== 'text') continue;
      const holder = items.find(item => item.kind === 'box' && item.element === text.element) ?? items.filter(item => item.kind === 'box' && item.element.contains(text.element)).at(-1);
      if (!holder) continue;
      const left = text.box.left - holder.box.left; const right = holder.box.right - text.box.right; const top = text.box.top - holder.box.top; const bottom = holder.box.bottom - text.box.bottom;
      if (left < 3 || right < 3) found.add(`texto encosta na borda (${Math.round(Math.min(left, right))}px): ${label(text.element)} em ${label(holder.element)}`);
      if (top < -1 || bottom < -1) found.add(`texto sai da caixa (${Math.round(Math.min(top, bottom))}px): ${label(text.element)} em ${label(holder.element)}`);
    }
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const a = items[i]; const b = items[j];
      if (a.element === b.element || a.element.contains(b.element) || b.element.contains(a.element) || a.layer !== b.layer) continue;
      const x = Math.max(a.box.left, b.box.left) - Math.min(a.box.right, b.box.right); const y = Math.max(a.box.top, b.box.top) - Math.min(a.box.bottom, b.box.bottom);
      if (x > GAP || y > GAP) continue;
      // Words of the same sentence, or a control inside the frame made for it.
      const block = (item: Item) => { let at = item.element; while (getComputedStyle(at).display.startsWith('inline') && at.parentElement && !['flex', 'grid', 'inline-flex', 'inline-grid'].includes(getComputedStyle(at.parentElement).display)) at = at.parentElement; return at; };
      const blockA = block(a); const blockB = block(b);
      if (blockA === blockB || (a.kind === 'text' && b.kind === 'text' && (blockA.contains(blockB) || blockB.contains(blockA)))) continue;
      const pair = `${label(a.element)} e ${label(b.element)}`;
      if (x < -1 && y < -1) { if (a.kind === 'text' && b.kind === 'text' && Math.min(-x, -y) < 4) continue; found.add(`um em cima do outro (${Math.round(Math.min(-x, -y))}px): ${pair}`); continue; }
      if (a.kind === 'text' && b.kind === 'text') { if (y < -4 && x < 4) found.add(`textos colados (${Math.round(x)}px): ${pair}`); continue; }
      const gap = Math.max(x, y); if (Math.min(x, y) > -4) continue; // only corners meet
      if (a.kind === 'box' && b.kind === 'box' ? gap < GAP : gap < 4) found.add(`colados (${Math.round(gap)}px): ${pair}`);
    }
    if (document.documentElement.scrollWidth > screenWidth + 1) found.add(`rolagem lateral: ${document.documentElement.scrollWidth} > ${screenWidth}`);
    if (dialog) { const box = dialog.getBoundingClientRect(); if (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1) found.add('janela passa da tela'); }
    else {
      // At the end of the page, the last content must be above the floating bottom menu.
      const before = scrollY; window.scrollTo(0, document.documentElement.scrollHeight);
      const bars = [...document.querySelectorAll('nav, div, footer')].filter(bar => shown(bar) && getComputedStyle(bar).position === 'fixed' && bar.getBoundingClientRect().bottom > innerHeight - 40 && bar.getBoundingClientRect().height < innerHeight / 2);
      for (const bar of bars) for (const element of document.querySelectorAll('main a[href], main button, main p, main input, footer a, footer p')) {
        if (bar.contains(element) || layerOf(element) || !shown(element)) continue; const box = element.getBoundingClientRect(); const top = bar.getBoundingClientRect().top;
        if (box.bottom > top - 4 && box.right > bar.getBoundingClientRect().left && box.left < bar.getBoundingClientRect().right) found.add(`atrás do menu de baixo: ${label(element)}`);
      }
      window.scrollTo(0, before);
    }
    return [...found];
  });
}
