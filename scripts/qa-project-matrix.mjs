import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { launch, watchCsp, isPidAlive, listProfilePids, axSnapshot, unnamedInteractive } from './cdp.mjs';
import { fixtureServer, offlinePage, publishSeed, sha256 } from './qa-project-fixture.mjs';
import { captureMatched } from './qa-overhaul-baseline.mjs';
import { installProbes } from './qa-project-measure.mjs';

const viewports = [[1440, 900, 1], [1024, 768, 1], [390, 844, 1], [360, 800, 1.3]];
const themes = ['light', 'dark'];
const quote = JSON.stringify;
const problems = shot => shot.failures.map(msg => shot.file + ': ' + msg);

async function capture(page, result, options) {
  const { out, injectOverflow, injectCsp, mockups } = options;
  const { routes, url, index } = result;
  const run = script => page.eval(`(async()=>{const {click, q, wait, inspect, scale}=window.probes; ${script}})()`);
  for (const [width, height, scale] of viewports) {
    const mobile = width < 600;
    await page.client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await page.client.send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    for (const theme of themes) {
      const label = `${width}x${height}-${theme}`;
      await page.client.send('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-color-scheme', value: theme === 'light' ? 'dark' : 'light' },
        { name: 'prefers-reduced-motion', value: 'reduce' },
      ] });
      const homeColors = new Map();
      const shot = async (surface, selector, align = null) => {
        if (Date.now() > options.deadline) throw new Error('Overhaul capture deadline exceeded');
        const info = await run(`return inspect(${quote(selector)},${quote(align)})`);
        for (const { key, color, backgroundColor } of info.statuses) {
          if (surface === 'Home') homeColors.set(key, { color, backgroundColor });
          const home = homeColors.get(key);
          if (home && (home.color !== color || home.backgroundColor !== backgroundColor)) {
            info.failures.push(`status ${key}: ${color}/${backgroundColor} differs from Home ${home.color}/${home.backgroundColor}`);
          }
        }
        assert.equal(info.theme, theme);
        assert.equal(info.scheme, theme);
        assert.equal(info.width, width);
        assert.equal(info.height, height);
        assert.ok(Math.abs(parseFloat(info.fontSize) - (mobile ? 17 : 14) * scale) < .05);
        const file = `shots/${surface}-${label}.png`;
        const { data } = await page.client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
        const bytes = Buffer.from(data, 'base64');
        assert.equal(bytes.readUInt32BE(16), width);
        assert.equal(bytes.readUInt32BE(20), height);
        fs.writeFileSync(path.join(out, file), bytes);
        const record = { surface, file, scale, ...info, sha256: sha256(bytes) };
        result.shots.push(record);
        return record;
      };
      const configure = `scale(${scale});click('#tabs [data-key="${theme}"]');`;
      await page.goto(url);
      await run(`await wait('.project-home'); ${configure}`);
      // System declares both schemes; compare painted backgrounds rather than the declaration.
      const [chosen, automatic, device] = await run(`const paint=()=>getComputedStyle(document.body).backgroundColor;
        const chosen=paint();click('#tabs [data-key="system"]');const automatic=paint();
        click('#tabs [data-key="${theme === 'light' ? 'dark' : 'light'}"]');const device=paint();
        click('#tabs [data-key="${theme}"]');return [chosen,automatic,device];`);
      assert.equal(automatic, device);
      assert.notEqual(automatic, chosen);
      if (injectOverflow) await run(`q('.project-table').style.minWidth = (innerWidth + 500)+'px';`);
      const home = await shot('Home', '.project-home');
      for (const key of ['review_requested', 'in_progress']) assert.ok(homeColors.has(key), `missing Home status ${key}`);
      assert.equal(home.rows.length, 6);
      assert.equal(new Set(home.rows).size, 6);
      assert.equal(home.transport, 'http');
      if (injectOverflow || injectCsp) return;
      assert.deepEqual(unnamedInteractive((await axSnapshot(page)).raw.nodes), []);
      for (const [key, count] of [['needsAnswer', 1], ['blocked', 2], ['review', 1], ['all', 6]]) {
        await run(`click('.project-filters [data-key="${key}"]')`);
        const record = await shot('Filter-' + key, '.project-filters', mobile ? 'start' : null);
        assert.equal(record.rows.length, count);
      }
      await run(`click('.project-filters [data-key="review"]');click('[data-project-row] button');await wait('[data-hub]')`);
      await shot('Hub-progress', '[data-hub]');
      assert.deepEqual(unnamedInteractive((await axSnapshot(page)).raw.nodes), []);
      await run(`click('[data-hub] [data-key="plans"]')`);
      await shot('Roadmap', '.ph-project-link');
      await run(`click('.ph-project-link');await wait('[data-hub]');click('[data-stage] summary');click('[data-plan] summary')`);
      await shot('Hub-plan', '[data-plan][open]', mobile ? 'center' : null);
      for (const tab of ['decisions', 'knowledge', 'results', 'compare']) {
        await run(`click('[data-hub-tab="${tab}"]')`);
        if (tab === 'compare') {
          const pixels = await run(`const images=[...document.querySelectorAll('.ph-media img')];
            for(const image of images){image.loading='eager';await image.decode()}
            return images.map(image=>image.naturalWidth);`);
          assert.deepEqual(pixels, [200, 200]);
        }
        const record = await shot('Hub-' + tab, `#ph-${tab}`, mobile ? 'start' : null);
        assert.equal(record.review, tab);
        if (tab === 'compare') assert.deepEqual(record.pinBadges.map(pin => pin.number), ['1', '2']);
      }
      await run(`click('[data-hub-tab="results"]');click('#ph-results [data-board-path="${routes.historical}"]')`);
      await shot('Historical-r1', '.ph-version');
      assert.equal(await run(`return BriefPage.state.ui.sourceSessionId`), 'sess-vl-closed');
      await run(`click('[data-act="rev-latest"]');await wait('.cv-page[data-sid="sess-vl-ui"]');`);
      await shot('Latest-r2', '.cv-panel');
      await run(`history.back();await wait('.ph-version');history.back();await wait('[data-hub]');
        click('[data-hub-tab="compare"]');click('[data-pin-id]');click('[data-board-path="${routes.pin}"]')`);
      await shot('Pin', '[data-pin-focus]', mobile ? 'start' : null);
      const pin = await run(`return q('[data-pin-focus]').dataset.pinFocus`);
      await run(`click('#rail [data-key="memento"]')`);
      await shot('Memento', '#memento-cards');
      await run(`history.back();await wait('[data-pin-focus]')`);
      await shot('Memento-back', '[data-pin-focus]', mobile ? 'start' : null);
      assert.equal(await run(`return q('[data-pin-focus]').dataset.pinFocus`), pin);
      await run(`history.forward();await wait('#memento-cards')`);
      await shot('Memento-forward', '#memento-cards');
      await run(`click('#rail [data-key="home"]');await wait('.project-home');
        const update=structuredClone(BriefPage.state.model);update.seq++;
        update.projects=update.projects.filter(p=>!p.flags.review);
        update.projectCatalogue.total=update.projects.length;update.projectCatalogue.counts.review=0;
        BriefPage.receive(update);BriefPage.apply();click('.project-filters [data-key="review"]');`);
      assert.ok(await run(`return q('.project-filters').innerText.includes('숨은 승인 대기 1건')`));
      await shot('Filter-empty', '.project-empty');
      await run(`click('.project-empty button')`);
      assert.equal((await shot('Filter-reset', '.project-table')).rows.length, 5);
      await run(`const input=q('#ph-lookup');input.value=${quote(routes.lookup)};
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
        if (!q('.project-home')) throw new Error('IME navigated');
        q('[data-lookup]').requestSubmit();await wait('[data-hub]');`);
      assert.equal(await run(`return location.pathname`), routes.project);
      await page.goto(index + '#' + routes.historical);
      await run(`await wait('.ph-version');scale(${scale});click('#rail [data-key="settings"]');
        click('#side [data-key="${theme}"]');if(BriefPage.state.ui.peek)click('#side [data-sh="toggleSide"]');`);
      const offline = await shot('Offline-r1', '.ph-version');
      assert.equal(offline.transport, 'file');
      assert.equal(await run(`return performance.getEntriesByType('resource').filter(e=>/^https?:/.test(e.name)).length`), 0);
    }
    for (const mock of mockups) {
      for (const [key, hash] of mock.shots) {
        await page.goto(pathToFileURL(mock.file).href + hash);
        await page.screenshot(path.join(out, 'shots', `mock-${width}x${height}-${key}.png`));
      }
    }
  }
}

// Compare the original five states and both Home inputs using the BEFORE camera.
export async function matchedScreens(page, opts, render) {
  const { dir, out, deadline } = opts;
  const matched = [];
  for (const projectCount of [3, 6, null]) {
    const source = new URL('../test/fixtures/view-model-board.json', import.meta.url);
    const vm = projectCount ? publishSeed(dir, projectCount, render).model : JSON.parse(fs.readFileSync(source, 'utf8'));
    if (!projectCount) offlinePage(dir, vm, render);
    const index = path.join(dir, 'index.html');
    const shots = await captureMatched(page, { index, vm, projectCount }, deadline);
    const input = sha256(fs.readFileSync(path.join(dir, 'data.js')));
    const htmlSha256 = sha256(fs.readFileSync(index));
    for (const { bytes, info } of shots) {
      const file = `shots/matched-${info.file}`;
      fs.writeFileSync(path.join(out, file), bytes);
      matched.push({ ...info, file, input, htmlSha256 });
    }
  }
  return matched;
}

export async function runOverhaul(options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-project-matrix-'));
  const deadline = Date.now() + 49000;
  const result = { shots: [], errors: [], violations: [], cleanup: {}, injectOverflow: options.injectOverflow, injectCsp: options.injectCsp };
  let page, server;
  try {
    const seed = publishSeed(dir);
    result.fixture = seed.info;
    result.routes = seed.routes;
    result.index = pathToFileURL(path.join(dir, 'index.html')).href;
    server = fixtureServer(seed, options.injectCsp);
    const { port } = await server.start();
    result.url = `http://127.0.0.1:${port}/`;
    page = await launch();
    const csp = await watchCsp(page);
    result.violations = csp.violations;
    result.notes = csp.notes;
    page.client.listeners.set('Runtime.exceptionThrown', [event => result.errors.push(event.exceptionDetails.exception?.description)]);
    await page.addInitScript(`(${installProbes})(${seed.model.generatedAt});`);
    await capture(page, result, { ...options, deadline });
    if (!options.injectOverflow && !options.injectCsp) {
      result.matched = await matchedScreens(page, { dir, out: options.out, deadline });
    }
  } catch (error) {
    result.errors.push(error.stack);
  } finally {
    try { await page?.close(); }
    finally {
      await server?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    result.cleanup = { pid: page?.pid, pidAlive: page && isPidAlive(page.pid), profilePids: page && listProfilePids(page.profileDir),
      profileRemoved: page && !fs.existsSync(page.profileDir), scratchRemoved: !fs.existsSync(dir), serverClosed: !server?.address() };
  }
  const cleanup = result.cleanup;
  const failures = [...result.errors, ...result.shots.flatMap(problems)];
  if (result.violations.length) failures.push(`CSP violations: ${result.violations.length}`);
  if (cleanup.pidAlive || cleanup.profilePids?.length || !cleanup.profileRemoved || !cleanup.scratchRemoved || !cleanup.serverClosed) {
    failures.push('Cleanup incomplete');
  }
  result.summary = { shots: result.shots.length, matched: result.matched?.length ?? 0, failures: failures.length, csp: result.violations.length, cleanup };
  fs.writeFileSync(path.join(options.out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result.summary));
  if (failures.length) console.error(failures.slice(0, 10).join('\n'));
  return !failures.length;
}
