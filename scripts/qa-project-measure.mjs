// Executed inside Chromium. Geometry is measured even below the fold, but never for hidden panels.
export function installProbes(now) {
  if (!['file:', 'http:'].includes(location.protocol)) return;
  localStorage.clear();
  sessionStorage.clear();
  Date.now = () => now;
  const q = selector => document.querySelector(selector);
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  const label = el => `${el.tagName}.${el.className} ${el.textContent.trim().slice(0, 32)}`;
  function click(selector) {
    const el = q(selector);
    if (!el || !visible(el) || el.disabled || el.closest('[inert]')) throw new Error('Unusable control ' + selector);
    el.click();
  }
  function wait(selector) {
    const ready = () => q(selector) && visible(q(selector));
    if (ready()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        if (ready()) { clearTimeout(timer); observer.disconnect(); resolve(); }
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error(`Missing ${selector}: ${q('#main')?.innerText.slice(0, 210)} ${location.pathname}`));
      }, 2500);
      observer.observe(document.body, { attributes: true, childList: true, subtree: true });
    });
  }
  function scale(factor) {
    if (factor === 1) return;
    const html = document.documentElement, style = getComputedStyle(html);
    const sizes = [...style].filter(key => key.startsWith('--fs-')).map(k => [k, style.getPropertyValue(k)]);
    html.style.fontSize = factor * 100 + '%';
    for (const [key, value] of sizes) html.style.setProperty(key, parseFloat(value) * factor + 'px');
  }
  const rgb = value => value.match(/[\d.]+/g).map(Number);
  const blend = (fg, bg) => bg.map((channel, i) => channel + (fg[i] - channel) * (fg[3] ?? 1));
  function background(el) {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const color = rgb(getComputedStyle(n).backgroundColor);
      layers.push(color);
      if ((color[3] ?? 1) === 1) break;
    }
    return layers.reverse().reduce((bg, color) => blend(color, bg), [255, 255, 255]);
  }
  const lum = color => color.reduce((sum, n, i) => {
    const s = n / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  }, 0);
  const contrast = (a, b) => (Math.max(lum(a), lum(b)) + .05) / (Math.min(lum(a), lum(b)) + .05);
  // Pins contain digits, not Korean body copy. Check both the line box and the rendered number.
  function measurePin(el) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const box = el.getBoundingClientRect(), text = range.getBoundingClientRect();
    const number = el.textContent.trim(), lineHeight = parseFloat(getComputedStyle(el).lineHeight);
    const overflow = Math.max(el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight,
      lineHeight - el.clientHeight, box.left - text.left, text.right - box.right, box.top - text.top, text.bottom - box.bottom);
    return { number, width: box.width, height: box.height, lineHeight, overflow };
  }
  async function inspect(selector, align) {
    await wait(selector);
    const main = q('#main'), html = document.documentElement;
    if (!main.innerText.trim() || q('#page-error') || main.closest('[inert]')) throw new Error('Blank or obscured ' + selector);
    await document.fonts.ready;
    await frame();
    await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {})));
    if (align) q(selector).scrollIntoView({ behavior: 'instant', block: align });
    else main.scrollTop = 0;
    await frame();
    const edges = [], targets = [], text = [], clipped = [];
    const floor = matchMedia('(pointer: coarse)').matches || innerWidth < 600 ? 44 : 24;
    for (const el of document.querySelectorAll('[data-shell] :is(button, input, summary, select, textarea, .sh-srch)')) {
      if (!visible(el) || el.disabled || el.closest('[inert]')) continue;
      const r = el.getBoundingClientRect(), style = getComputedStyle(el);
      targets.push({ label: label(el), size: Math.min(r.width, r.height) });
      const inset = style.boxShadow.includes('inset') && style.boxShadow.match(/rgba?\([^)]+\)/)?.[0];
      const border = parseFloat(style.borderTopWidth) && rgb(style.borderTopColor);
      const edge = border && (border[3] ?? 1) ? border : inset && rgb(inset);
      if (!edge) continue;
      const outside = background(el.parentElement), inside = background(el);
      const painted = blend(edge, inside);
      edges.push({ label: label(el), ratio: contrast(painted, outside), painted, outside });
    }
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!/[가-힣]/.test(walker.currentNode.data) || !visible(el) || el.closest('svg, .project-table thead') && innerWidth < 900) continue;
      const style = getComputedStyle(el);
      const ratio = parseFloat(style.lineHeight) / parseFloat(style.fontSize);
      text.push({ label: label(el), ratio: Number.isFinite(ratio) ? ratio : 0 });
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 &&
        (el.closest('.ph') || ['hidden', 'clip'].includes(style.overflowX)) && !el.matches('.tb .tt')) clipped.push(label(el));
    }
    const pinBadges = [...main.querySelectorAll('.fb-pin span')].filter(visible).map(measurePin);
    for (const pin of pinBadges) {
      if (!/^\d+$/.test(pin.number) || pin.overflow > 1) clipped.push(`.fb-pin span ${pin.number} (${pin.overflow}px)`);
    }
    const statuses = [...main.querySelectorAll('.ph-status')].filter(visible).map(el => {
      const { color, backgroundColor } = getComputedStyle(el);
      return { key: el.dataset.status, label: el.textContent.trim(), color, backgroundColor };
    });
    const view = BriefPage.state.ui.view, themeGaps = [];
    if (innerWidth < 600 && ['home', 'project'].includes(view)) {
      const tabs = q('.sh-tabs'), bounds = tabs.getBoundingClientRect();
      const controls = [...tabs.querySelectorAll('.sh-tabs > .sh-setr .sh-chip')].filter(visible);
      const boxes = controls.map(el => el.getBoundingClientRect());
      if (boxes.length !== 3) clipped.push('missing theme controls');
      for (const [i, box] of boxes.entries()) {
        if (i) themeGaps.push(box.left - boxes[i - 1].right);
        if (box.top !== boxes[0].top || box.left < bounds.left || box.right > bounds.right ||
            controls[i].scrollWidth > controls[i].clientWidth + 1) clipped.push(label(controls[i]));
      }
    }
    const overflow = Math.max(html.scrollWidth - innerWidth, main.scrollWidth - main.clientWidth);
    const failures = [
      ...themeGaps.filter(gap => gap < 8).map(gap => `theme gap ${gap}px`),
      ...statuses.filter(s => !s.key).map(s => `missing data-status: ${s.label}`),
      ...(overflow > 1 ? [`overflow ${overflow}px`] : []), ...clipped.map(name => `clipped ${name}`),
      ...targets.filter(x => x.size < floor - .1).map(x => `target ${x.size} ${x.label}`),
      ...text.filter(x => x.ratio < 1.35).map(x => `leading ${x.ratio.toFixed(2)} ${x.label}`),
      ...edges.filter(x => x.ratio < 3).map(x => `edge ${x.ratio.toFixed(2)} ${x.label}`),
    ];
    const min = (list, key) => list.length ? Math.min(...list.map(x => x[key])) : null;
    return { width: innerWidth, height: innerHeight, theme: html.dataset.theme, scheme: getComputedStyle(html).colorScheme,
      transport: BriefPage.transport(), view, fontSize: getComputedStyle(document.body).fontSize,
      mainScroll: main.scrollTop, overflow, pinBadges, statuses, themeGaps,
      targetFloor: floor, targets: targets.length, minTarget: min(targets, 'size'),
      korean: text.length, minLeading: min(text, 'ratio'), controlEdges: edges.length, minContrast: min(edges, 'ratio'),
      rows: [...document.querySelectorAll('[data-project-row]')].map(node => node.dataset.projectRow),
      review: q('[data-hub-tab][aria-selected=true]')?.dataset.hubTab, failures };
  }
  window.probes = { click, wait, scale, inspect, q };
}
