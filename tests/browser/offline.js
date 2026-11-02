const frame = document.querySelector('#app-frame'), output = document.querySelector('#results');
const base = frame.dataset.base, draft = 'offline draft 中文\nkeep this unapplied';
const code = 'TMX_v3|1,137,0,1,0,0.00,720,0,8000';
const assert = (value,message) => { if (!value) throw Error(message); };
const write = text => { output.textContent += '\n'+text; };
const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function until(check) {
  const deadline = Date.now()+20000;
  while(Date.now()<deadline) { if(await check()) return; await pause(50); }
  throw Error('Timed out waiting for production app');
}
document.querySelector('#prepare').addEventListener('click', async event => {
  event.target.disabled = true; output.textContent = 'Preparing';
  try {
    await until(() => frame.contentDocument.querySelector('#codec-textarea'));
    await frame.contentWindow.navigator.serviceWorker.ready;
    await until(() => frame.contentWindow.navigator.serviceWorker.controller);
    const names = (await caches.keys()).filter(name => name.startsWith(`tonematrixex-static:${base}:`));
    assert(names.length===1,'Expected one complete cache for this scope');
    const cache = await caches.open(names[0]), keys = await cache.keys();
    const paths = keys.map(key => new URL(key.url).pathname);
    assert(paths.every(path => path.startsWith(base) && !path.includes('/pm/')),'Foreign or showcase resource cached');
    assert(paths.filter(path => /\/samples\/.*\.(mp3|wav)$/.test(path)).length===26,'Not all live samples were precached');
    assert(paths.some(path => /Mp3Exporter-.*\.js$/.test(path)) && paths.some(path => /lamejs-.*\.js$/.test(path)),'Lazy export resources missing');
    const doc=frame.contentDocument, textarea=doc.querySelector('#codec-textarea');
    textarea.value=code; doc.querySelector('#btn-apply-codec').click();
    await until(() => doc.querySelector('input[name="bpm"]')?.value==='137');
    textarea.value=draft;
    write(`PASS ${keys.length} scoped assets cached, including 26 samples and lazy export chunks; no showcase MP3`);
    write('READY: stop the production server now'); document.querySelector('#offline').disabled=false;
  } catch(error) { write('FAIL: '+error.message); console.error(error); event.target.disabled=false; }
});
document.querySelector('#offline').addEventListener('click', async event => {
  event.target.disabled=true;
  try {
    const loaded = new Promise(resolve => frame.addEventListener('load',resolve,{once:true}));
    frame.contentWindow.location.reload(); await loaded;
    await until(() => frame.contentDocument.querySelector('input[name="bpm"]')?.value==='137');
    const doc=frame.contentDocument;
    assert(doc.querySelector('#codec-textarea').value===draft,'Unapplied draft lost during offline reload');
    assert(doc.querySelector('input[name="volume"]').value==='0','Applied project lost during offline reload');
    doc.querySelector('button[title="English"]').click();
    await until(() => doc.querySelector('#btn-play-stop').textContent==='▶ Play');
    await until(() => doc.querySelector('.desc-body').textContent.includes('This project was initially inspired'));
    write('PASS server stopped: actual app reloads, restores project/draft and switches language/description');
    for(const wave of ['piano','musicbox']) {
      const select=doc.querySelector('select[name="waveType"]'); select.value=wave; select.dispatchEvent(new Event('change'));
      await until(() => !select.disabled && select.value===wave && doc.querySelector('.audio-load-status')?.textContent==='');
    }
    assert(doc.querySelector('#codec-textarea').value===draft,'Parameter updates overwrote draft');
    write('PASS piano and musicbox load with the server offline; draft retained');
    write('ALL OFFLINE CHECKS PASSED; export can now be tested'); document.querySelector('#export').disabled=false;
  } catch(error) { write('FAIL: '+error.message); console.error(error); event.target.disabled=false; }
});
// Download with a real click in the top-level app (some browsers block nested synthetic downloads).
document.querySelector('#export').addEventListener('click',() => location.assign(base));
