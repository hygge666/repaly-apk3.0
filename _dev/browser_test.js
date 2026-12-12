// 用 CDP 在真实无头 Edge 中模拟上传 APK，验证完整 UI 流程
const path = 'C:/Users/huangy/WorkBuddy/spaces/2026_12_09_08-49-49/_dev/test_sample.apk';

(async () => {
  let targets;
  for (let i = 0; i < 20; i++) {
    try { targets = await (await fetch('http://127.0.0.1:9222/json')).json(); if (targets.length) break; } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
  }
  const page = targets.find(t => t.type === 'page' && t.url.includes('8899'));
  if (!page) throw new Error('未找到浏览器页面: ' + JSON.stringify(targets.map(t => t.url)));
  console.log('PAGE:', page.url);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pending = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });

  await send('Runtime.enable'); await send('DOM.enable');
  const doc = await send('DOM.getDocument');
  const root = doc.result.root.nodeId;
  const inp = await send('DOM.querySelector', { nodeId: root, selector: '#fileInput' });
  await send('DOM.setFileInputFiles', { nodeId: inp.result.nodeId, files: [path] });

  let state = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 250));
    const ev = await send('Runtime.evaluate', { expression: `document.querySelector('#result').classList.contains('on')`, returnByValue: true });
    if (ev.result.result.value) break;
  }
  const expr = `JSON.stringify({
    title: document.title,
    resultVisible: document.querySelector('#result').classList.contains('on'),
    cards: [...document.querySelectorAll('#cards .card')].map(c => c.querySelector('.k').textContent + '=' + c.querySelector('.v').textContent),
    urlTabCount: document.querySelector('#tabUrlN').textContent,
    packerTabCount: document.querySelector('#tabPackN').textContent,
    firstUrl: (document.querySelector('#urlBody tr td a') || {}).textContent || null,
    urlRows: document.querySelectorAll('#urlBody tr').length,
    overviewHost: document.querySelector('#hostBars .nm') ? document.querySelector('#hostBars .nm').textContent : null,
    baseInfo: document.querySelector('#baseInfo').textContent.replace(/\\s+/g,' ').slice(0,160),
    consoleErrors: (window.__errs || [])
  })`;
  const out = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  console.log('RESULT:', out.result.result.value);

  // 切换 tab 验证可用性
  await send('Runtime.evaluate', { expression: `document.querySelector('.tab[data-v=links]').click(); true` });
  const tab = await send('Runtime.evaluate', { expression: `document.querySelector('#v-links').classList.contains('active')`, returnByValue: true });
  console.log('LINKS_TAB_ACTIVE:', tab.result.result.value);

  // 搜索过滤验证
  await send('Runtime.evaluate', { expression: `document.querySelector('#urlSearch').value='pay.test-domain';document.querySelector('#urlSearch').dispatchEvent(new Event('input'));true` });
  const filtered = await send('Runtime.evaluate', { expression: `document.querySelectorAll('#urlBody tr').length + '|' + (document.querySelector('#urlBody a')||{}).textContent`, returnByValue: true });
  console.log('FILTER:', filtered.result.result.value);
  ws.close();
})().catch(e => { console.error('FAIL', e); process.exit(1); });
