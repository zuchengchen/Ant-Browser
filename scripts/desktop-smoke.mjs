// Invoke via test-keypouch-smoke.sh. All business calls go to an actual client.
// Mock only Ant environment, local instance creation/open/running and native exit.
import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'

const [site, bridge, dest] = process.argv.slice(2)
for (const value of [site, bridge]) assert.ok(/^http:\/\/127\.0\.0\.1:\d+(\/\w+)?$/.test(value))
const {chromium} = createRequire(resolve(process.env.KEYPOUCH_DIR, 'package.json'))('playwright')
const {TEST_LOGIN_PASSWORD: login, TEST_LOCAL_PASSWORD: local, TEST_FINAL_INPUT: finalInput, ANT_DIST: dist} = process.env
assert.ok(login && local && finalInput)
const hash = b => createHash('sha256').update(b).digest('hex')
const report = {started:new Date(), scope:'Local KeyPouch and desktop vault with real frontend. Browser instance methods and native exit are simulated.', passed:false, cases:[], screenshots:[], calls:[], pageErrors:[], assets:[]}
const assets = []
const browser = await chromium.launch({args:['--disable-gpu','--disable-background-networking','--disable-sync']})
const page = await browser.newPage({viewport:{width:1366,height:768}, serviceWorkers:'block'})
page.setDefaultTimeout(8000)
const id = k => page.getByTestId(k)
const btn = name => page.getByRole('button',{name,exact:true})
const show = locator => locator.waitFor({state:'visible'})
const hide = locator => locator.waitFor({state:'hidden'})
const showing = (locator, text) => show(locator.filter({hasText:text}))
const shot = async label => {
  const name = label+'.png'
  const png = await page.screenshot({path:resolve(dest,name), animations:'disabled', mask:[
    page.locator('input[type=password], #record-form input, #record-form textarea, .totp .code, [data-testid="input-username"], [data-testid="current-user"]')
  ]})
  report.screenshots.push({name,sha256:hash(png),width:png.readUInt32BE(16),height:png.readUInt32BE(20)})
}
async function send(method,args=[]) {
  const resp = await fetch(bridge,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({method,args})})
  assert.equal(resp.status,200)
  const {result,error} = await resp.json()
  assert.equal(error,false)
  return result
}
async function step(name, fn) {
  const entry = {name,passed:false}
  report.cases.push(entry)
  await fn()
  assert.equal(report.pageErrors.length,0)
  entry.passed=true
  console.log('PASS',name)
}
async function init() {
  page.on('pageerror',e=>report.pageErrors.push(e.name))
  page.on('console',m=>{ if (m.type()==='error' && !m.text().startsWith('Failed to load resource:')) report.pageErrors.push(hash(m.text())) })
  await page.route('**/*',route=>{
    const req=route.request()
    return new URL(req.url()).origin===site && req.method()==='GET' ? route.continue() : route.abort()
  })
  page.on('response',resp=>{
    const path=new URL(resp.url()).pathname
    if (!/^\/assets\/[\w.-]+\.(js|css)$/.test(path)) return
    assets.push((async()=>{
      const data=await resp.body()
      report.assets.push({path, hash:hash(data), match:data.equals(await readFile(resolve(dist,'.'+path)))})
    })().catch(()=>report.assets.push({path,match:false})))
  })
  await page.exposeBinding('__app',async({frame},method,args)=>{
    assert.ok(frame===page.mainFrame() && new URL(frame.url()).origin===site)
    assert.match(method,/^(KeyDesktop(Control|Status|Request)|QuitAppOnly|events)$/)
    const result=await send(method,args)
    if (method!=='events') report.calls.push({method,action:method==='KeyDesktopControl'?args[0]:undefined,
      path:method==='KeyDesktopRequest'?args[0]+' '+args[1].split('?')[0].replace(/\/drafts\/.+/,'/drafts/:id'):undefined,
      status:result?.status,at:new Date()})
    return result
  })
  const manifest=JSON.parse(await readFile(resolve(dist,'../package.json'),'utf8'))
  await page.addInitScript(({version})=>{
    const listeners=new Map()
    const on=(name,fn)=>{if(!listeners.has(name)) listeners.set(name,new Set()); listeners.get(name).add(fn);return ()=>listeners.get(name)?.delete(fn)}
    window.runtime={EventsOn:on,EventsOnMultiple:on,EventsOff:name=>listeners.delete(name),Environment:async()=>({platform:'linux'})}
    const fixtures={IsAppReady:true,GetAppConfig:{version},GetAppUpdatePreferences:{channel:'stable'},GetKeyPouchSettings:{siteUrl:'http://127.0.0.1/'},
      GetLogLevel:'info', GetAppLogs:[], GetLaunchServerInfo:{preferredPort:19876,ready:false,baseUrl:'http://127.0.0.1:19876'}}
    const st=window.smoke={calls:[],running:[],exit:[],writes:[],pending:new Map(),opens:0,batches:[],cancels:[]}
    window.addEventListener('key:instance-opened',()=>st.opens++)
    document.addEventListener('input',e=>{if(e.target.dataset?.testid==='input-username') st.lastInput=performance.now()},true)
    document.addEventListener('click',e=>{
      if(e.target.closest('button')?.textContent?.trim()==='仅退出应用') st.confirmed=performance.now()
    },true)
    window.go={main:{App:new Proxy({},{get(_,method){
      if (typeof method!=='string'||method==='then') return undefined
      if (method==='KeyDesktopRunning') return async()=>[...st.running]
      if (['KeyDesktopRefund','KeyDesktopOpen','KeyDesktopLink'].includes(method)) return async(...args)=>{
        st.calls.push({method,args})
      }
      if (method==='KeyDesktopBeginBatch') return async()=>{
        const batch=String(st.batches.length+1).padStart(32,'0')
        st.batches.push(batch)
        return batch
      }
      if (method==='KeyDesktopCancelBatch') return async batch=>{
        const pending=st.calls.filter(c=>c.batch===batch && st.pending.has(c.id))
        st.cancels.push({batch,pending:pending.length})
        // Only the last two requests are still waiting for the native
        // launcher. An idempotent cleanup after completion cancels nothing.
        for (const {id} of pending.slice(-2)) st.pending.get(id)('stopped')
      }
      if (method==='KeyDesktopOpenBatch') return (id,batch)=>new Promise((ok,fail)=>{
        const entry={method,id,batch,inFlight:st.pending.size+1}
        st.calls.push(entry)
        st.pending.set(id,result=>{
          st.pending.delete(id)
          entry.result=result
          if (result==='stopped') return fail('已停止后续打开')
          if (result==='failed') return fail(new Error('测试实例操作失败'))
          st.running.push(id)
          ok()
        })
      })
      if(method==='QuitAppOnly') return async()=>{
        const elapsed=performance.now()-st.confirmed
        const saved=await window.__app(method,[])
        st.exit.push({saved,elapsed})
      }
      if(!method.startsWith('KeyDesktop')) return async()=>fixtures[method]??(method.includes('List')?[]:undefined)
      return async(...args)=>{
        if(method==='KeyDesktopRequest'&&/\/api\/ant\/|\/ant-instance-opens|\/refunded$/.test(args[1])) st.calls.push({method,path:args[1]})
        if(method==='KeyDesktopRequest'&&args[0]==='POST'&&args[1]==='/api/login'){
          const reply=await window.__app(method,args)
          st.loginStatus=reply.status
          return reply
        }
        if(method==='KeyDesktopRequest'&&args[0]==='PUT'&&args[1].startsWith('/api/drafts/')){
          const t=performance.now()
          const entry={fromInput:t-st.lastInput,fromConfirmation:st.confirmed>=st.lastInput?t-st.confirmed:-1}
          st.writes.push(entry)
          const reply=await window.__app(method,args)
          entry.status=reply.status
          return reply
        }
        return window.__app(method,args)
      }
    }})}}
    let pending=false
    setInterval(async()=>{
      if(pending) return
      pending=true
      try {for(const {name,data} of await window.__app('events',[])) listeners.get(name)?.forEach(fn=>fn(data))}
      finally {pending=false}
    },50)
  },{version:manifest.version})
  const response=await page.goto(site)
  const index=await response.body()
  assert.ok(index.equals(await readFile(resolve(dist,'index.html'))))
  report.index=hash(index)
  await id('login-username').fill('alice')
  await id('login-password').fill(login)
  await id('login-submit').click()
  await page.waitForFunction(()=>window.smoke.loginStatus===200)
  await show(id('key-initializing'))
  await showing(id('key-imported'),'已同步 0 条变更')
  await hide(id('login-submit'))
  assert.equal((await send('KeyDesktopStatus')).initializing,true)
  assert.equal((await send('KeyDesktopRequest',['GET','/api/session',''])).status,200)
  assert.equal((await send('KeyDesktopRequest',['GET','/api/records',''])).status,503)
  assert.equal(await id('record-row').count(),0)
  const indicator=id('key-global-sync')
  await showing(indicator,'后台同步中')
  await shot('initializing')
  await page.locator('nav a[href="/notifications"]').click()
  await show(page.getByRole('heading',{name:'通知中心'}))
  await showing(indicator,'后台同步中')
  await showing(indicator,'已保存 0 条')
  await shot('background-sync')
  await page.locator('nav a[href="/key/sync"]').click()
  await show(id('sync-imported'))
  await page.locator('nav a[href="/key"]').click()
  await show(id('key-initializing'))
  await hide(id('login-submit'))
  await id('key-init-pause').click()
  await show(id('key-init-resume'))
  await showing(indicator,'已暂停')
  const paused=await send('KeyDesktopStatus')
  assert.equal(paused.initializing,true)
  assert.equal(paused.state,'paused')
  await id('key-init-resume').click()
  await show(id('key-init-pause'))
  await showing(indicator,'后台同步中')
  assert.equal(await send('releaseFirstPull'),true)
  await showing(indicator,'已同步')
  await show(id('record-row').nth(5))
  await hide(id('key-initializing'))
  await hide(indicator)
  assert.equal((await send('KeyDesktopStatus')).initializing,false)
  assert.equal(report.calls.filter(c=>c.path==='POST /api/login').length,1)
}
async function verifyQuickPick() {
  const count=id('pick-first-count')
  const pick=id('pick-first-records')
  const selected=()=>id('pick-row').evaluateAll(rows=>rows.map(row=>row.checked))
  assert.equal(await count.inputValue(),'10')
  await show(btn('选中前 10 条'))
  // The default exceeds the six records currently loaded.
  await pick.click()
  await showing(id('bulk-bar'),'已选 6 条')
  assert.deepEqual(await selected(),Array(6).fill(true))
  for(const value of ['', '0', '-1', '1.5']) {
    await count.fill(value)
    assert.ok(await pick.isDisabled())
  }
  await count.fill('3')
  await show(btn('选中前 3 条'))
  assert.deepEqual(await selected(),Array(6).fill(true))
  await pick.click()
  await showing(id('bulk-bar'),'已选 3 条')
  assert.deepEqual(await selected(),[true,true,true,false,false,false])
  await shot('quick-pick')
  await btn('取消选择').click()
  await hide(id('bulk-bar'))
  assert.deepEqual(await selected(),Array(6).fill(false))
  // Changing the preference alone must persist without running a bulk action.
  await count.fill('4')
  await page.locator('nav a[href="/notifications"]').click()
  await show(page.getByRole('heading',{name:'通知中心'}))
  await page.locator('nav a[href="/key"]').click()
  await show(id('record-row').nth(5))
  assert.equal(await count.inputValue(),'4')
  assert.deepEqual(await selected(),Array(6).fill(false))
}
async function verifyLocalRefund() {
  const email='picktest007@example.test'
  const {items}=JSON.parse((await send('KeyDesktopRequest',['GET','/api/records?q='+encodeURIComponent(email),''])).body)
  const record=items.find(r=>r.username===email)
  assert.equal(record.refunded,false)
  const viewport=page.viewportSize()
  for (const layout of ['record-row','record-card']) {
    if (layout==='record-card') await page.setViewportSize({width:700,height:800})
    const row=page.locator(`[data-testid="${layout}"][data-username="${email}"]`)
    const start=await page.evaluate(()=>window.smoke.calls.length)
    await row.getByTestId('record-refund').click()
    await page.waitForFunction(n=>window.smoke.calls.length>n,start)
    assert.deepEqual(await page.evaluate(n=>window.smoke.calls.slice(n),start),[{method:'KeyDesktopRefund',args:[record.id]}])
    assert.equal(await row.getByTestId('record-refunded').inputValue(),'false')
    assert.equal(await id('ant-instance-dialog').count(),0)
  }
  await page.setViewportSize(viewport)
  console.log('PASS 表格和卡片中的退款只在本机启动所选账号，不配对、不更改退款标记')
}
async function verifyPagedQuickPick() {
  // Exercise both the 50-row first page and the 200-row API boundary.
  const records=JSON.parse((await send('KeyDesktopRequest',['GET','/api/records',''])).body).items
  const text=Array.from({length:210},(_,i)=>`picktest${String(i).padStart(3,'0')}@example.test----synthetic-password----JBSWY3DPEHPK3PXP`).join('\n')
  const reply=await send('KeyDesktopRequest',['POST','/api/records/import',JSON.stringify({group_id:records[0].group_id,text})])
  assert.equal(reply.status,201)
  await showing(id('record-total'),'共 216 条')
  await showing(id('sync-status'),'已同步')
  await id('search').fill('picktest')
  await showing(id('record-total'),'共 210 条')
  await id('sort-username').click()
  await show(page.locator('[data-testid="record-row"][data-username="picktest000@example.test"]'))
  assert.equal(await id('record-row').count(),50)
  await verifyLocalRefund()
  await id('pick-first-count').fill('205')
  await id('pick-first-count').press('Enter')
  await showing(id('bulk-bar'),'已选 205 条')
  const chosen=await id('record-row').evaluateAll(rows=>rows.filter(row=>row.querySelector('[data-testid="pick-row"]').checked).map(row=>row.dataset.username))
  assert.deepEqual(chosen,Array.from({length:205},(_,i)=>`picktest${String(i).padStart(3,'0')}@example.test`))
  await id('search').fill('')
  await showing(id('record-total'),'共 216 条')
  await hide(id('bulk-bar'))
}
const picks=[0,2,3,4,5]
let ids,names
async function batch(stop=false) {
  const [start,previous]=await page.evaluate(()=>[window.smoke.calls.length,window.smoke.cancels.length])
  await id('bulk-ant-open').click()
  await show(id('batch-ant-dialog'))
  // Hold every promise until all selected accounts have been submitted.
  async function inFlight(...indexes) {
    await page.waitForFunction(n=>window.smoke.pending.size===n,indexes.length)
    const pending=await page.evaluate(()=>[...window.smoke.pending.keys()])
    assert.deepEqual(pending,indexes.map(i=>ids[i]))
    for (const i of indexes) await showing(id('batch-ant-current'),names[i])
  }
  const results=id('batch-ant-results').locator('li')
  async function finish(i,result='opened') {
    await page.evaluate(({key,result})=>window.smoke.pending.get(key)(result),{key:ids[i],result})
    await showing(results.filter({hasText:names[i]}),result==='opened'?'已打开':'测试实例操作失败')
  }
  await inFlight(0,1,2,3,4)
  const tokens=await page.evaluate(()=>window.smoke.batches)
  assert.equal(tokens.length,stop?2:1)
  const batch=tokens.at(-1)
  assert.ok(batch && (!stop || batch!==tokens[0]))
  if (stop) {
    await btn('停止后续打开').click()
    await inFlight(0,1,2)
    for (const i of [3,4]) await showing(results.filter({hasText:names[i]}),'已停止')
    await finish(2)
    await finish(1)
  } else {
    await shot('batch-parallel')
    await finish(1,'failed')
    await inFlight(0,2,3,4)
    await finish(3)
    await inFlight(0,2,4)
    await finish(4)
    await finish(2)
  }
  await finish(0)
  await hide(id('batch-ant-current'))
  await showing(id('batch-ant-progress'),stop?'共 5 条 · 已打开 3 条 · 失败 0 条':'共 5 条 · 已打开 4 条 · 失败 1 条')
  if (stop) await showing(id('batch-ant-dialog'),'剩余 2 条未处理')
  assert.equal(await results.count(),ids.length)
  for (let i=0;i<ids.length;i++) await showing(results.nth(i),names[i])
  const calls=await page.evaluate(start=>window.smoke.calls.slice(start),start)
  assert.deepEqual(calls,ids.map((id,i)=>({
    method:'KeyDesktopOpenBatch',id,batch,inFlight:i+1,
    result:stop && i>=ids.length-2?'stopped':!stop && i===1?'failed':'opened'
  })))
  assert.equal(await page.evaluate(()=>window.smoke.pending.size),0)
  const cancels=await page.evaluate(n=>window.smoke.cancels.slice(n),previous)
  assert.deepEqual(cancels,stop?[{batch,pending:ids.length},{batch,pending:0}]:[{batch,pending:0}])
  await shot(stop?'batch-stop':'batch-open')
  await id('batch-ant-dialog').locator('.actions button').click()
  await hide(id('batch-ant-dialog'))
}
// Keyboard activation avoids waiting out the 400 ms autosave during a modal
// transition. Verify that the actual confirmation event starts the write.
const exit = async value=>{
  await id('input-username').fill(value)
  await btn('关闭窗口').press('Enter')
  await btn('仅退出应用').press('Enter')
}
try {
  await step('首次拉取等待期间登录已完成，可切换 Ant 页面，返回后自动显示同步结果',init)
  await step('默认选前 10 条，可修改并记住条数，已选账号仅保留批量打开实例入口',async()=>{
    await verifyQuickPick()
    const records=JSON.parse((await send('KeyDesktopRequest',['GET','/api/records',''])).body).items
    const rows=await id('record-row').evaluateAll(xs=>xs.map(x=>x.dataset.username))
    assert.equal(rows.length,6)
    names=picks.map(i=>rows[i])
    ids=names.map(name=>records.find(r=>r.username===name).id)
    assert.equal(new Set(ids).size,picks.length)
    for(const i of [3,0,5,4,2]) await id('record-row').nth(i).getByTestId('pick-row').check()
    await showing(id('bulk-ant-open'),'批量打开实例')
    assert.equal(await id('bulk-ant-create').count(),0)
    assert.equal(await btn('批量创建实例').count(),0)
  })
  await step('勾选项全部并行打开，部分失败、乱序完成时仍按账号显示结果并跳过未选项',async()=>{
    await batch()
    assert.equal(await page.evaluate(()=>window.smoke.opens),4)
    for(const i of [0,3,4,5]) await showing(id('record-row').nth(i).getByTestId('record-ant'),'运行中')
    for(const i of [1,2]) await showing(id('record-row').nth(i).getByTestId('record-ant'),'打开')
    await shot('running')
  })
  await step('停止仅取消未启动的请求，待已启动的实例完成后释放批次',async()=>{
    await batch(true)
    assert.equal(await page.evaluate(()=>window.smoke.opens),7)
  })
  await verifyPagedQuickPick()
  await step('设置本地密码、锁定、解锁，以及暂停和恢复同步',async()=>{
    await id('sync-status').click()
    await btn('本地安全').click()
    await page.getByLabel('设置本地密码').fill(local)
    await page.getByLabel('再次输入本地密码').fill(local)
    await btn('保存设置').click()
    await btn('立即锁定').click()
    await show(btn('解锁'))
    await shot('unlock')
    await page.locator('.ks-header a').click()
    await show(id('key-locked'))
    assert.equal(await id('record-row').count(),0)
    await shot('locked')
    await btn('前往同步中心解锁').click()
    await page.getByLabel('本地解锁密码').fill(local)
    await btn('解锁').click()
    await show(id('record-row').nth(3))
    await id('sync-status').click()
    await btn('暂停同步').click()
    await btn('恢复同步').click()
    await btn('立即同步').click()
    await btn('暂停同步').click()
    await show(btn('恢复同步'))
    await shot('paused')
    await page.locator('.ks-header a').click()
    await show(id('record-row').nth(3))
  })
  await step('模拟本地队列写入失败，关闭流程保留原始输入并阻止退出',async()=>{
    assert.equal(await send('failWrites'),true)
    await id('new-record').click()
    await exit('unfinished@')
    await showing(id('draft-status'),'草稿保存失败')
    await show(page.getByText('请等待当前操作完成或重试草稿保存后再关闭。',{exact:true}))
    assert.equal(await id('input-username').inputValue(),'unfinished@')
    assert.equal(await page.evaluate(()=>window.smoke.exit.length),0)
    const rejected=await page.evaluate(()=>window.smoke.writes.at(-1))
    assert.ok(rejected.status===500 && rejected.fromInput<400 && rejected.fromConfirmation>=0 && rejected.fromConfirmation<150)
    assert.equal(JSON.parse((await send('KeyDesktopRequest',['GET','/api/drafts',''])).body).length,0)
    await shot('write-failure')
    assert.equal(await send('allowWrites'),true)
  })
  await step('确认退出即提交最新草稿，退出回调读取到待传数据',async()=>{
    await exit(finalInput)
    await page.waitForFunction(()=>window.smoke.exit.length>0)
    Object.assign(report,await page.evaluate(()=>{
      const {writes,exit,calls:dispatch,cancels}=window.smoke
      return {writes,exit,dispatch,cancels}
    }))
    assert.equal(report.exit.length,1)
    assert.equal(report.exit[0].saved,true)
    const put=report.writes.at(-1)
    assert.ok(put.status===200 && put.fromInput<400 && put.fromConfirmation>=0 && put.fromConfirmation<150)
    await Promise.all(assets)
    assert.ok(report.assets.some(a=>a.path.endsWith('.js'))&&report.assets.every(a=>a.match))
  })
  report.passed=true
} catch(e) {
  report.failure={name:e.name,code:e.code,line:String(e.stack).match(/desktop-smoke\.mjs:\d+:\d+/)?.[0]}
  report.writes=await page.evaluate(()=>window.smoke?.writes).catch(()=>[])
  console.log('FAIL', report.failure)
  await shot('failure').catch(()=>{})
  process.exitCode=1
} finally {
  await browser.close()
  report.finished=new Date()
  await writeFile(resolve(dest,'smoke.json'),JSON.stringify(report,null,2),{flag:'wx'})
}
