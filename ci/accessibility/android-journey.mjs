import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const target = 'com.mooneva.app.debug';
const home = join(process.env.RUNNER_TEMP, 'aloud');
const cli = join(home, 'bin/aloud.mjs');
const out = 'android-journey';
const results = [];
// The test branch runs the daily smoke test. The PR keeps the extended suite.
// Both smoke tests can also be selected explicitly when running locally.
const periodSmoke = process.argv.includes('--period-smoke');
const dailySmoke = !periodSmoke && (process.argv.includes('--daily-smoke') ||
  (process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF_NAME === 'fix/talkback-waits-20261128'));
// The clinical seed mode answers one question in minutes instead of hours: does
// the record the app can hold render as text on Insights? It seeds every field
// the app's own import path supports, then skips every screen capture.
const seedSmoke = process.argv.includes('--seed-smoke');
const smoke = periodSmoke || dailySmoke || seedSmoke;
const delay = ms => new Promise(r => setTimeout(r, ms));
await mkdir(out, {recursive:true});
const adb = (...args) => execFileSync('adb',args,{encoding:'utf8',timeout:20000}).trim();
function tool(args, timeout=480000) {
  const r = spawnSync(process.execPath,[cli,...args],{stdio:'inherit',timeout});
  if(r.error || r.status!==0) throw new Error('Aloud '+args[0]+': '+(r.error?.message || r.status));
}
async function record(id, fn) {
  try { const details=await fn(); results.push({id, outcome:'observed',...details}); console.log('OBSERVED '+id); }
  catch(e) { results.push({id,outcome:'failed',error:String(e)}); console.error(id,e); }
  finally { await writeFile(join(out,'summary.json'),JSON.stringify(results,null,2)); }
}
let port, socket, seq=0;
const pending=new Map();
async function attach() {
  const pid=adb('shell','pidof',target);
  assert.match(pid,/^\d+$/);
  const sockets=adb('shell','cat','/proc/net/unix');
  const name='webview_devtools_remote_'+pid;
  assert.ok(sockets.includes('@'+name), 'Debug WebView DevTools socket unavailable');
  port=adb('forward','tcp:0','localabstract:'+name);
  assert.match(port,/^\d+$/);
  const pages=await (await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(10000)})).json();
  const app=pages.filter(p=>p.type==='page' && /^https?:\/\/localhost(?:[:/]|$)/.test(p.url));
  assert.equal(app.length,1,'Expected one local Mooneva WebView');
  const url=new URL(app[0].webSocketDebuggerUrl);
  url.hostname='127.0.0.1'; url.port=port;
  socket=new WebSocket(url);
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('CDP connect timeout')),10000);
    socket.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
    socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('CDP connect failed'));},{once:true});
  });
  socket.addEventListener('message',e=>{
    const m=JSON.parse(e.data);
    if(m.method==='Page.javascriptDialogOpening'){
      // Android WebView reports the page dialog over CDP and also renders it as a
      // native window. Accepting here is what unblocks the page; that native
      // window can outlive the acceptance, so the journey closes it separately.
      socket.send(JSON.stringify({id:++seq,method:'Page.handleJavaScriptDialog',params:{accept:true}}));
      return;
    }
    const p=pending.get(m.id);
    if(!p)return;
    pending.delete(m.id);clearTimeout(p.timer);
    if(m.error)p.reject(new Error(JSON.stringify(m.error)));else p.resolve(m.result);
  });
}
async function cdp(method,params) {
  const id=++seq;
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout'));},10000);
    pending.set(id,{resolve,reject,timer});
    socket.send(JSON.stringify({id,method,params}));
  });
  return result;
}
async function evaluate(expression) {
  const result=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
  if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function wait(fn,label) {
  for(let i=0;i<30;i++){const v=await fn();if(v)return v;await delay(350);}
  throw Error('Screen preparation failed: '+label);
}
// CDP is used ONLY to prepare a screen through its existing UI. It is not
// TalkBack interaction evidence and never writes storage or app internals.
async function click(name,{prefix=false,selector='button,[role="tab"],[role="switch"]',optional=false}={}) {
  const fn=()=>evaluate(`(() => {
    const wanted=${JSON.stringify(name.toLowerCase())};
    const found=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e=>{
      const clone=e.cloneNode(true);
      clone.querySelectorAll('[aria-hidden="true"]').forEach(n=>n.remove());
      const label=(e.getAttribute('aria-label')||clone.textContent||'').trim().replace(/\\s+/g,' ').toLowerCase();
      return e.getClientRects().length && !e.disabled && (${prefix} ? label.startsWith(wanted):label===wanted);
    });
    if(found.length!==1)return false;
    found[0].click();return true;
  })()`);
  if(optional){await fn();return;}
  await wait(fn,name);await delay(500);
}
async function clickSelector(selector) {
  await wait(()=>evaluate(`(() => {const a=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e=>e.getClientRects().length&&!e.disabled);if(a.length!==1)return false;a[0].click();return true;})()`),selector);
  await delay(500);
}
async function expectText(text) {
  await wait(()=>evaluate(`document.body.innerText.toLowerCase().includes(${JSON.stringify(text.toLowerCase())})`),text);
}
// Keep the original traversal and its raw evidence. Retry only specific
// capture failures; a reduced-motion-only observation is not a default-mode pass.
async function captureScreen(id,root) {
  await mkdir(root,{recursive:true});
  const args=['android','--config','ci/accessibility/aloud.config.json','--nav','current-screen','--screen-id',id,'--talkback','focus','--tts','logging','--talkback-max-steps','200','--no-gate','--out',root];
  const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:480000,maxBuffer:8*1024*1024});
  const log=[r.stdout,r.stderr,r.error?.message].filter(Boolean).join('\n');
  console.log(log);
  await writeFile(join(root,'capture.log'),log);
  if(r.error || r.status!==0) {
    const e=new Error('Aloud capture failed for '+id+': '+(r.error?.message || r.status));
    e.captureLog=log;
    throw e;
  }
  const s=JSON.parse(await readFile(join(root,'android','summary.json'),'utf8'));
  const evidence=s.screens[id];
  assert.equal(evidence?.transcriptSource,'talkback-focus');
  assert.equal(evidence?.talkBackFocus?.coverage?.complete,true);
  assert.ok(evidence.utterances>0);
  assert.equal(evidence.talkBackFocus.speechSource,'logging-tts');
}
async function motionEvidence() {
  return evaluate("({reduced:matchMedia('(prefers-reduced-motion: reduce)').matches, animations:document.getAnimations().map(a=>({name:a.animationName||a.constructor.name, state:a.playState, iterations:String(a.effect?.getTiming().iterations)}))})");
}
async function screen(id) {
  await record(id,async()=>{
    const root=join(out,id);
    await mkdir(root,{recursive:true});
    const before=await motionEvidence();
    await writeFile(join(root,'motion-before.json'),JSON.stringify(before,null,2));
    try {
      await captureScreen(id,root);
      return {captureMode:'default',attempts:1};
    } catch(first) {
      const log=first.captureLog||'';
      const missingTree=/a11y-dump\.xml: No such file or directory/i.test(log);
      const missingFocus=/no matching focus and speech evidence/i.test(log);
      if(!missingTree && !missingFocus)throw first;
      console.warn('Original capture failed for '+id+'; retaining evidence and retrying '+(missingTree?'with reduced motion':'in default mode'));
      await writeFile(join(root,'first-failure.txt'),String(first)+'\n'+log);
      // Stop any TalkBack session left by the failed capture before retrying.
      tool(['talkback','disable'],60000);
      if(missingTree) {
        // Record the underlying uiautomator diagnostic without trusting a stale dump.
        const diagnostic=spawnSync('adb',['shell','uiautomator','dump','/sdcard/mooneva-diagnostic.xml'],{encoding:'utf8',timeout:25000});
        await writeFile(join(root,'uiautomator-diagnostic.txt'),[diagnostic.stdout,diagnostic.stderr,diagnostic.error?.message].filter(Boolean).join('\n'));
        try {adb('shell','rm','-f','/sdcard/mooneva-diagnostic.xml');}catch{}
        const retryRoot=join(root,'reduced-motion-retry');
        await mkdir(retryRoot,{recursive:true});
        try {
          await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
          await delay(1200);
          const after=await motionEvidence();
          await writeFile(join(retryRoot,'motion.json'),JSON.stringify(after,null,2));
          assert.equal(after.reduced,true,'WebView did not apply reduced-motion preference');
          await captureScreen(id,retryRoot);
          // A successful alternate configuration is useful evidence, but
          // leave CI failing until the original mode is validated.
          throw new Error('Default capture failed; reduced-motion traversal observed successfully (see reduced-motion-retry)');
        } finally {
          await cdp('Emulation.setEmulatedMedia',{features:[]});
          await delay(500);
        }
      }
      await delay(1200);
      await captureScreen(id,join(root,'default-retry'));
      return {captureMode:'default-retry',attempts:2,firstFailure:String(first)};
    }
  });
}
async function selectWithTalkBack(name,id,check) {
  const {createInteractionSession}=await import(pathToFileURL(join(home,'src/android/talkback-interaction.mjs')).href);
  tool(['talkback','enable'],60000);
  let session;
  try {
    session=createInteractionSession({out:join(out,'interactions'),target,screen:id});
    await session.start();
    let step=await session.command('first');
    const wanted=name.toLowerCase();
    for(let i=0;i<100;i++){
      if(step.after.text.trim().toLowerCase()===wanted || step.speech.some(s=>s.text.toLowerCase().startsWith(wanted+',')))break;
      if(i===99)throw Error('TalkBack never reached '+name);
      step=await session.command('next');
    }
    const activation=await session.command('activate');
    assert.equal(activation.status,'observed');
    assert.ok(await check(),'UI state did not change after TalkBack activation');
    const speech=activation.speech.map(s=>s.text).join(' ').toLowerCase();
    // A click is not sufficient proof that state was announced.
    const native=activation.after;
    assert.ok((native.checked || native.selected || /pressed|checked|selected/.test(native.stateDescription||'')) &&
      /\b(pressed|checked|selected|on)\b/.test(speech) && !/not (pressed|checked|selected)|unselected|unchecked/.test(speech),'Selection state not verified in native evidence and speech: '+speech);
  } finally {
    try { if(session) await session.finish(); } finally { tool(['talkback','disable'],60000); }
  }
}
// Bound searches within Aloud's command budget and detect repeated native focus.
// No direct click, synthetic success, or relaxation of the speech/state assertions.
function focusSearchGuard(id) {
  const visits = new Map();
  const history = [];
  return {
    observe(step) {
      const n=step.after;
      const key=JSON.stringify([n?.windowId,n?.id,n?.className,n?.text,n?.description,n?.bounds]);
      const count=(visits.get(key)||0)+1;
      visits.set(key,count);
      history.push({node:n?.id,text:n?.text,description:n?.description,bounds:n?.bounds,elapsedMs:step.elapsedMs,status:step.status,visits:count});
      if(n?.id && count>=5) throw Error('Repeated TalkBack focus (5 visits): '+id+' '+key);
    },
    async save() {
      await mkdir(join(out,'focus-search'),{recursive:true});
      await writeFile(join(out,'focus-search',id+'.json'),JSON.stringify({focusSteps:history.length,distinctNodes:visits.size,history},null,2));
    }
  };
}
const normalizeNativeText=s=>String(s??'').trim().toLowerCase().replace(/\s+/g,' ');
function matchesSpokenWebEdit(node,spoken,label,placeholder) {
  // WebView can expose empty native text and description, while TalkBack
  // announces the accessible label and placeholder in the same utterance.
  if(!node?.enabled || !node.accessibilityFocused || !/EditText$/.test(node.className??'') ||
     normalizeNativeText(node.text) || normalizeNativeText(node.description) || !placeholder) return false;
  return spoken.includes(label+' '+placeholder+', edit box');
}
function isVerifiedNotesActivation(command,focused,target) {
  const match=node=>node?.accessibilityFocused && node.enabled &&
    node.packageName===target && node.viewId==='daily-log-notes-input' &&
    node.className==='android.widget.EditText' && node.id===focused?.id &&
    node.windowId===focused?.windowId;
  return command?.action==='activate' && command.status==='window-changed' &&
    command.actionDispatched===true && !!focused?.id && match(focused) &&
    match(command.before) && match(command.after) &&
    (command.speech??[]).some(s=>normalizeNativeText(s.text)==='browse mode off');
}
// Native focus and activation are the input path; CDP only observes public UI.
// A failed native action is recorded before fixture recovery for later captures.
async function activateNative(name,id,check,{selection=false,typeText,role,expectedFocusChange=false}={}) {
  const {createInteractionSession}=await import(pathToFileURL(join(home,'src/android/talkback-interaction.mjs')).href);
  tool(['talkback','enable'],60000);
  let session;
  const guard=focusSearchGuard(id);
  try {
    session=createInteractionSession({out:join(out,'interactions'),target,screen:id});
    await session.start();
    const wanted=name.trim().toLowerCase().replace(/\s+/g,' ');
    const normalize=normalizeNativeText;
    const editPlaceholder=typeText===undefined?'':normalize(await evaluate(
      "document.querySelector('#daily-log-notes-input')?.getAttribute('placeholder')"));
    let step=await session.command('first');
    for(let i=0;i<98;i++){
      guard.observe(step);
      const node=step.after;
      const native=normalize(node?.text);
      const description=normalize(node?.description);
      const spoken=(step.speech??[]).map(s=>normalize(s.text));
      // Never activate a help paragraph merely because it mentions the button's name.
      // Require the exact accessible name, matching speech and a native interactive role.
      const namedExactly=native===wanted || description===wanted;
      const spokenExactly=spoken.some(s=>{
        const nameAndRole=(selection || role==='date' || role==='tab') ? s.replace(/^(?:on|off|pressed|not pressed|checked|unchecked|selected|unselected)(?: current date)?,\s*/, '') : s;
        return nameAndRole===wanted || nameAndRole.startsWith(wanted+',');
      });
      const className=String(node?.className??'');
      const actionable=role==='tab'
        ? Boolean(node?.enabled && node?.clickable && spoken.includes(wanted+', tab'))
        : typeText===undefined
          ? Boolean(node?.enabled && node?.clickable && (role==='date' ? /ToggleButton$/.test(className) : /(?:Button|CheckBox|Switch|RadioButton)$/.test(className)))
          : Boolean(node?.enabled && /EditText$/.test(className));
      if(actionable && ((namedExactly && spokenExactly) ||
        (typeText!==undefined && matchesSpokenWebEdit(node,spoken,wanted,editPlaceholder))))break;
      if(i===97)throw Error('TalkBack target not found within session command budget: '+name);
      step=await session.command('next');
    }
    let action;
    let verifiedTransition=false;
    let notesKeyboardTransition=false;
    try {
      action=await session.command('activate');
      assert.equal(action.status,'observed','Native activation not observed');
    } catch (error) {
      // A button can disappear after a successful activation. Aloud records
      // the command, then rejects it because the accessibility focus moved.
      // Accept this only for explicit navigation actions, only if the same
      // focused button received the action, and only after observing the
      // intended UI change. Never issue a second activation to "recover".
      const command=session.result.commands.at(-1);
      if (typeText!==undefined &&
          error.message==='interaction activate: window-changed' &&
          isVerifiedNotesActivation(command,step.after,target)) {
        // Any verified native Notes activation may open the IME and report a
        // window change while TalkBack still reports the same app editor: the
        // strict node evidence above (same viewId, class, package, node and
        // window before and after, plus the spoken mode switch) is the real
        // acceptance gate, not the caller id.
        action=command;
        notesKeyboardTransition=true;
      } else {
        if (!expectedFocusChange || selection || typeText!==undefined ||
          error.message!=='interaction activate: activation-target-changed' ||
          command?.action!=='activate' || command.status!=='activation-target-changed' ||
          command.actionDispatched!==true || command.before?.id!==step.after?.id ||
          !command.before?.accessibilityFocused || !command.after?.accessibilityFocused ||
          command.after?.id===command.before?.id ||
          command.after?.windowId!==command.before?.windowId ||
          command.after?.packageName!==target) throw error;
        await wait(check,'UI effect after TalkBack moved focus: '+id);
        action=command;
        verifiedTransition=true;
        console.log('VERIFIED_TALKBACK_FOCUS_TRANSITION '+id);
      }
    }
    if(selection) {
      const native=action.after;
      const speech=action.speech.map(s=>s.text).join(' ').toLowerCase();
      assert.ok((native.checked || native.selected || /pressed|checked|selected/.test(native.stateDescription||'')) &&
        /\b(pressed|checked|selected|on)\b/.test(speech) && !/not (pressed|checked|selected)|unselected|unchecked|\boff\b/.test(speech),
        'Selected state not verified in native evidence and speech: '+speech);
    }
    if(typeText!==undefined){
      await wait(()=>evaluate("document.activeElement?.matches('textarea#daily-log-notes-input')"),'native Notes edit focus');
      // Synthetic hardware keyboard input after TalkBack focused the editor.
      // This is not a gesture or a test of the soft keyboard.
      adb('shell','input','text',typeText.replace(/ /g,'%s'));
      await wait(check,'typed text in the TalkBack-focused note');
      if(notesKeyboardTransition) console.log('VERIFIED_TALKBACK_NOTES_KEYBOARD_TRANSITION '+id);
      // Dismiss only a visible IME with the simulated hardware Back key.
      // Never use Back when the IME is hidden, because it would navigate the app.
      if (/\bmInputShown=true\b/.test(adb('shell','dumpsys','input_method'))) {
        adb('shell','input','keyevent','KEYCODE_BACK');
        await wait(()=>!/\bmInputShown=true\b/.test(adb('shell','dumpsys','input_method')),'keyboard dismissed');
      }
    }
    if (!verifiedTransition) await wait(check,'UI effect of TalkBack action '+id);
    return {input:'talkback-native',keyboardInput:typeText!==undefined?'adb-hardware-text':undefined, verifiedTransition};
  } finally {
    try {if(session)await session.finish();} finally {
      try {await guard.save();} finally {tool(['talkback','disable'],60000);}
    }
  }
}
const todaySelector='button[aria-current="date"]:not([aria-hidden="true"])';
const todayAttribute=attr=>evaluate('document.querySelector('+JSON.stringify(todaySelector)+')?.getAttribute('+JSON.stringify(attr)+')');
const periodEditOpen=()=>evaluate("!![...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Done' && e.getClientRects().length)");
const tabSelected=name=>evaluate("[...document.querySelectorAll('[role=tab]')].some(e=>e.textContent.trim()==="+JSON.stringify(name)+" && e.getAttribute('aria-selected')==='true')");
async function nativeTab(name,id){
  return activateNative(name,id,()=>tabSelected(name),{selection:true,role:'tab'});
}

async function periodSmokeJourney() {
  const stage = async (id, fn) => {
    const details = await fn();
    console.log('PERIOD_SMOKE_OK ' + id);
    return details;
  };
  const name = await todayAttribute('aria-label');
  assert.ok(name, 'Today is missing an accessible name');
  const hasPeriod = async () => (await todayAttribute('aria-label'))?.split(',').some(part => part.trim() === 'Period');
  assert.equal(await hasPeriod(), false, 'Fixture must start without a period for today');
  await stage('open',()=>activateNative('Period?','smoke-period-open',periodEditOpen,{expectedFocusChange:true}));
  assert.equal(await todayAttribute('aria-pressed'),'false','Today must start unselected in the editor');
  await stage('choose',async()=>{
    const label = await todayAttribute('aria-label');
    assert.ok(label,'The date in the editor must have an accessible name');
    await activateNative(label,'smoke-period-choose',async()=>await todayAttribute('aria-pressed')==='true',{selection:true});
  });
  await stage('save',()=>activateNative('Done','smoke-period-save',async()=>!await periodEditOpen() && await hasPeriod(),{expectedFocusChange:true}));
  await stage('reopen',()=>activateNative('Edit Period','smoke-period-reopen',periodEditOpen,{expectedFocusChange:true}));
  assert.equal(await todayAttribute('aria-pressed'),'true','The same day must still be selected after reopening');
  assert.equal(await hasPeriod(),true,'The reopened date must be marked as a period');
  return {input:'talkback-native',savedAfterReopen:true};
}

async function dailySmokeJourney() {
  const stage=async (id, fn)=>{
    const details=await fn();
    console.log('DAILY_SMOKE_OK '+id);
    return details;
  };
  const editor=()=>evaluate("!!document.querySelector('.daily-log-panel [role=tablist]')");
  const preview=()=>evaluate("!!document.querySelector('.day-preview-edit-button')");
  const dateAction=async (id, check)=>{
    const name=await todayAttribute('aria-label');
    assert.ok(name,'Today is missing an accessible name');
    return activateNative(name,id,check,{role:'date',expectedFocusChange:true});
  };

  // No synthetic clicks after onboarding. CDP only checks visible app state.
  assert.ok(!await editor() && !await preview(),'Expected a fresh calendar');
  await stage('open',()=>dateAction('daily-open',editor));
  await stage('body',()=>nativeTab('Body','daily-body'));
  const symptom=await evaluate("document.querySelector('#daily-log-panel-symptoms button[aria-pressed=false]')?.textContent.trim()");
  assert.ok(symptom,'No unselected built-in symptom');
  const selected=()=>evaluate("[...document.querySelectorAll('#daily-log-panel-symptoms button')].some(e=>e.textContent.trim()==="+JSON.stringify(symptom)+" && e.getAttribute('aria-pressed')==='true')");
  await stage('symptom',()=>activateNative(symptom,'daily-symptom',selected,{selection:true}));
  await stage('notes',()=>nativeTab('Notes','daily-notes'));
  const note='Accessibility test note';
  const saved=()=>evaluate("document.querySelector('#daily-log-notes-input')?.value==="+JSON.stringify(note));
  await stage('enter-note',()=>activateNative('Notes','daily-enter-note',saved,{typeText:note}));
  await delay(900); // allow the application's save debounce to finish
  await stage('close',()=>activateNative('Close','daily-close',async()=>!await editor()&&!await preview(),{expectedFocusChange:true}));
  await stage('reopen',()=>dateAction('daily-reopen-preview',preview));
  assert.ok(await evaluate("document.querySelector('.day-preview-note-text')?.textContent.trim()==="+JSON.stringify(note)),'Saved note not shown on the reopened day');
  await stage('edit',()=>activateNative('Tap to Edit','daily-reopen-editor',editor,{expectedFocusChange:true}));
  await nativeTab('Body','daily-check-body');
  assert.ok(await selected(),'Symptom not retained after reopening day');
  await nativeTab('Notes','daily-check-notes');
  assert.ok(await saved(),'Note not retained after reopening day');
  console.log('DAILY_SMOKE_OK persisted');
  return {input:'TalkBack navigation and activation; ADB hardware text after native Notes focus',savedAfterReopen:true};
}

// The record cannot be written by hand: every store sits in localStorage sealed
// with a key derived from a device secret. It is imported through the app's own
// file importer instead, the same path a person migrating from another tracker
// uses, so the app validates the fixture rather than being written around.
async function clinicalSeedJourney() {
  const pad=n=>String(n).padStart(2,'0');
  const iso=offset=>{const d=new Date();d.setDate(d.getDate()+offset);
    return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;};
  // Three period starts inside the default 90-day window: two closed 28-day
  // cycles, which is what the cycle history chart needs, plus the open cycle the
  // newest start begins. Bleeding runs run heaviest first over 5 days because the
  // importer derives periods from runs and starts one on a non-spotting day.
  const rows=[];
  for(const start of [-64,-36,-8]) [3,2,1,1,0].forEach((flow,day)=>
    rows.push({date:iso(start+day),'bleeding.value':String(flow)}));
  // Every other field the importer maps, on days that carry no bleeding so no
  // extra period appears: symptoms, mood, discharge, desire, sex and notes.
  rows.push({date:iso(-20),'pain.cramps':'true','pain.headache':'true',
    'mood.happy':'true','mood.anxious':'true','mucus.texture':'1',
    'note.value':'Imported note for the accessibility fixture'});
  rows.push({date:iso(-21),'desire.value':'2','sex.condom':'true'});
  rows.push({date:iso(-22),'sex.none':'true','sex.partner':'true','mucus.texture':'2'});
  rows.push({date:iso(-23),'temperature.value':'36.6','temperature.time':'07:30'});
  rows.push({date:iso(-45),'mucus.feeling':'0','note.value':'Second imported note'});
  const columns=['date',...new Set(rows.flatMap(r=>Object.keys(r)).filter(k=>k!=='date'))];
  const csv=[columns.join(','),...rows.map(r=>columns.map(c=>r[c]??'').join(','))].join('\n');

  await click('Settings',{selector:'nav button'});
  await click('Data Management',{prefix:true}); await expectText('Data Management');
  await cdp('Page.enable',{});
  const injected=await evaluate(`(() => {
    const input=document.querySelector('[data-testid="import-from-app"] input[type=file]');
    if(!input)return 'no-input';
    const file=new File([${JSON.stringify(csv)}],'drip-export.csv',{type:'text/csv'});
    const data=new DataTransfer();
    data.items.add(file);
    input.files=data.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
    return 'dispatched';
  })()`);
  assert.equal(injected,'dispatched','Import file input unavailable');
  // The page dialog is accepted over CDP by the socket handler, which unblocks
  // the importer. Its native window can survive that acceptance and would cover
  // the next screens and swallow TalkBack focus, so close it the way a person
  // would whenever Android still reports it.
  await delay(1800);
  let dialogDump='';
  try {
    adb('shell','uiautomator','dump','/sdcard/seed-dialog.xml');
    dialogDump=adb('shell','cat','/sdcard/seed-dialog.xml');
  } catch { /* no dump available: nothing to dismiss */ }
  if(/text="OK"/.test(dialogDump)&&/text="CANCEL"/.test(dialogDump)){
    adb('shell','input','keyevent','KEYCODE_BACK');
    await delay(800);
    console.log('Dismissed the lingering native import dialog');
  }
  // The importer reloads the app once it commits the merge.
  await delay(1500);
  await wait(async()=>{try{return await evaluate("!!document.querySelector('nav')");}catch{return false;}},'app after import');

  await click('Insights',{selector:'nav button'});
  const summaries=await evaluate("[...document.querySelectorAll('[role=img]')].map(e=>e.getAttribute('aria-label'))");
  // A vacuous pass would be a lie: the seeded record is exactly what makes both
  // charts render, so both must be present and both must speak.
  assert.ok(summaries.length>=2,'Seeded record did not render both aggregate charts');
  assert.ok(summaries.every(label=>String(label).trim().length>0),'A chart renders with no accessible text summary');
  assert.ok(summaries.some(label=>/\d/.test(String(label))),'Chart summaries carry no computed numbers');
  await record('insights-range-native',async()=>{
    // Insights opens on 3 Months (90 days), so prove a change natively and put
    // the default back instead of leaving the shorter range pressed.
    await activateNative('30 Days','seed-range-30d',
      ()=>evaluate("document.querySelector('button[aria-pressed=\"true\"]')?.textContent.trim()==='30 Days'"),{selection:true});
    await activateNative('3 Months','seed-range-default',
      ()=>evaluate("document.querySelector('button[aria-pressed=\"true\"]')?.textContent.trim()==='3 Months'"),{selection:true});
    return {input:'talkback-native',rangeRestored:true};
  });
  return {input:'talkback-native and app import',seededDays:rows.length,charts:summaries.length};
}

try {
  await attach();
  await expectText('Choose your language');
  if (!smoke) await record('weekday-real-activation',()=>selectWithTalkBack('Sunday','weekday',()=>evaluate(
    "Array.from(document.querySelectorAll('button')).some(e=>e.textContent.trim()==='Sunday'&&e.getAttribute('aria-pressed')==='true')")));
  // Reset the fixture via the UI whether the interaction passed or failed.
  await click('Monday');
  await click('Continue'); await expectText('Your Body. Your Data. Your Device.'); if (!smoke) await screen('privacy');
  await click('Start Tracking'); await expectText('calibrate your cycle'); if (!smoke) await screen('calibration');
  await click('Next'); await expectText('What is your focus?'); if (!smoke) await screen('goal');
  await click('Track Cycle',{prefix:true}); await click('Continue'); await expectText('Cycle Management'); if (!smoke) await screen('cycle-setup');
  await click('Continue'); await expectText('Camouflage Mode'); if (!smoke) await screen('camouflage');
  await click('Skip Tutorial'); await expectText("Here's how to get started"); if (!smoke) await screen('get-started');
  await click("Let's Go"); await wait(()=>evaluate("!!document.querySelector('nav')"),'main navigation');
  await click('Close',{selector:'[role="dialog"] button',optional:true});
  if (seedSmoke) {
    // Onboarding above ran through CDP clicks only. Nothing measured here depends
    // on how the record was created, only that the app renders it as text.
    await record('clinical-seed-fixture',clinicalSeedJourney);
  } else if (dailySmoke) {
    await record('daily-smoke-native',dailySmokeJourney);
  } else if (periodSmoke) {
    // Only onboarding above can use CDP clicks. No recovery clicks can mask
    // a failed TalkBack action once the measured calendar journey starts.
    await record('period-smoke-native',periodSmokeJourney);
  } else {
    await screen('calendar');
    await record('period-open-native',()=>activateNative('Period?','period-open-native',periodEditOpen,{expectedFocusChange:true}));
    if(!await periodEditOpen()){console.warn('Fixture recovery: open period editor via CDP');await click('Period?');}
    await screen('period-edit');
    await record('period-day-native',async()=>{
      assert.equal(await todayAttribute('aria-pressed'),'false','Expected a fresh unselected fixture date');
      return activateNative(await todayAttribute('aria-label'),'period-day-native',async()=>await todayAttribute('aria-pressed')==='true',{selection:true});
    });
    if(await todayAttribute('aria-pressed')!=='true'){console.warn('Fixture recovery: select period day via CDP');await clickSelector(todaySelector);}
    await record('period-save-native',()=>activateNative('Done','period-save-native',async()=>!await periodEditOpen() && (await todayAttribute('aria-label'))?.includes('Period'),{expectedFocusChange:true}));
    if(await periodEditOpen()){console.warn('Fixture recovery: save period via CDP');await click('Done');}
    await screen('calendar-period');
    await clickSelector('button[aria-current="date"]:not([aria-hidden="true"])');
    if(!await evaluate("!!document.querySelector('[role=tablist]')")) await clickSelector('button[aria-current="date"]:not([aria-hidden="true"])');
    await wait(()=>evaluate("!!document.querySelector('[role=tablist]')"),'daily log');
    await screen('daily-flow');
    for(const tab of ['Mood','Body','Notes','Meds']){
      await click(tab,{selector:'[role="tab"]'}); await screen('daily-'+tab.toLowerCase());
    }
    // Keep the screen captures above independent of the functional tests below.
    await record('daily-functional-native',async()=>{
      await nativeTab('Body','native-body-tab');
      const symptom=await evaluate("document.querySelector('#daily-log-panel-symptoms button[aria-pressed=false]')?.textContent.trim()");
      assert.ok(symptom,'No unselected built-in symptom');
      const symptomSelected=()=>evaluate("[...document.querySelectorAll('#daily-log-panel-symptoms button')].some(e=>e.textContent.trim()==="+JSON.stringify(symptom)+" && e.getAttribute('aria-pressed')==='true')");
      await activateNative(symptom,'native-symptom-select',symptomSelected,{selection:true});
      await nativeTab('Notes','native-notes-tab');
      const note='Accessibility test note';
      const noteSaved=()=>evaluate("document.querySelector('textarea[aria-label=\"Notes\"]')?.value==="+JSON.stringify(note));
      await activateNative('Notes','native-note-entry',noteSaved,{typeText:note});
      await delay(900); // app debounces saves by 600 ms
      // Close replaces the focused button with the resumed WebView root, and
      // reopening the day or editor moves accessibility focus day-to-preview;
      // both are the same expectable TalkBack transitions the other journeys
      // already tolerate via expectedFocusChange, verified by the harness against
      // public UI state before acceptance.
      await activateNative('Close','native-close-log',()=>evaluate("!document.querySelector('[role=tablist]')"),{expectedFocusChange:true});
      // Existing data opens the day preview first. Editing then happens through
      // the preview's own "Tap to Edit" control, never by reactivating the date
      // cell: once the preview takes over, the cell is gone from TalkBack's
      // focus order and a second swipe search ends at the focus edge.
      const dayPreview=()=>evaluate("!!document.querySelector('.day-preview-edit-button')");
      await activateNative(await todayAttribute('aria-label'),'native-reopen-day',dayPreview,{role:'date',expectedFocusChange:true});
      await activateNative('Tap to Edit','native-reopen-editor',()=>evaluate("!!document.querySelector('[role=tablist]')"),{expectedFocusChange:true});
      await nativeTab('Body','native-check-symptom-tab');
      assert.ok(await symptomSelected(),'Symptom not retained after reopening day');
      await nativeTab('Notes','native-check-note-tab');
      assert.ok(await noteSaved(),'Note not retained after reopening day');
      return {input:'talkback-native and synthetic keyboard',savedAfterReopen:true};
    });
    await click('Insights',{selector:'nav button'}); await screen('insights');
    // Insights must read as text, not as pictures: no rendered chart may be
    // silent to assistive technology, and a chart that does render must carry
    // computed numbers. The range pills then announce their pressed state, so
    // TalkBack proves one natively and restores the default range before the
    // settings journey continues. A fixed minimum chart count is wrong here:
    // both aggregate charts deliberately render a "need more data" card
    // instead of a graphic when the fixture has one day of flow and one cycle,
    // so the journey must not demand a chart the product is right not to draw.
    const chartSummaries=await evaluate("[...document.querySelectorAll(\"[role=img]\")]"
      +".map(e=>e.getAttribute(\"aria-label\"))");
    assert.ok(chartSummaries.every(label=>String(label).trim().length>0),
      'Insights renders a chart with no accessible text summary');
    assert.ok(chartSummaries.length===0||chartSummaries.some(label=>/\d/.test(String(label))),
      'Insights chart summaries carry no computed numbers');
    await record('insights-range-native',async()=>{
      // Insights opens on 3 Months, which is the persisted default, so prove a
      // change natively and put that default back afterwards.
      await activateNative('30 Days','insights-range-30d',
        ()=>evaluate("document.querySelector(\'button[aria-pressed=\"true\"]\')?.textContent.trim()===\'30 Days\'"),
        {selection:true});
      await activateNative('3 Months','insights-range-90d-back',
        ()=>evaluate("document.querySelector(\'button[aria-pressed=\"true\"]\')?.textContent.trim()===\'3 Months\'"),
        {selection:true});
      return {input:'talkback-native',rangeRestored:true};
    });
    await click('Settings',{selector:'nav button'}); await screen('settings');
    await click('Reminders',{prefix:true}); await expectText('Notification Manager'); await screen('reminders');
    await click('Back'); await screen('settings-return');
    await click('Data Management',{prefix:true}); await expectText('Data Management'); await screen('data-management');
    adb('shell','input','keyevent','4'); await delay(600);
    await click('Export for Doctor',{prefix:true}); await screen('report-warning');
    await click('Generate Private Report'); await expectText('Report Preview'); await screen('clinical-report');
  }
} catch(e) {
  results.push({id:'journey-setup',outcome:'failed',error:String(e)}); console.error(e);
} finally {
  socket?.close();
  if(port)try{adb('forward','--remove','tcp:'+port);}catch{}
  await writeFile(join(out,'summary.json'),JSON.stringify(results,null,2));
}
if(results.some(r=>r.outcome==='failed'))process.exitCode=1;
