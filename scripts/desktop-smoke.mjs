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
    page.locator('input[type=password], [data-testid="input-username"], [data-testid="current-user"]')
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
    const st=window.smoke={calls:[],running:[],exit:[],writes:[],overlap:false,opens:0}
    window.addEventListener('key:instance-opened',()=>st.opens++)
    document.addEventListener('input',e=>{if(e.target.dataset?.testid==='input-username') st.lastInput=performance.now()},true)
    document.addEventListener('click',e=>{
      if(e.target.closest('button')?.textContent?.trim()==='仅退出应用') st.confirmed=performance.now()
    },true)
    window.go={main:{App:new Proxy({},{get(_,method){
      if (typeof method!=='string'||method==='then') return undefined
      if (method==='KeyDesktopRunning') return async()=>[...st.running]
      if (method==='KeyDesktopOpen'||method==='KeyDesktopCreate') return id=>new Promise((ok,fail)=>{
        if(st.finish) st.overlap=true
        const entry={method,id}
        st.calls.push(entry)
        st.finish=success=>{
          st.finish=null
          entry.success=success
          if (!success) return fail(new Error('测试实例操作失败'))
          if(method==='KeyDesktopOpen') st.running.push(id)
          ok()
        }
      })
      if(method==='QuitAppOnly') return async()=>{
        const elapsed=performance.now()-st.confirmed
        const saved=await window.__app(method,[])
        st.exit.push({saved,elapsed})
      }
      if(!method.startsWith('KeyDesktop')) return async()=>fixtures[method]??(method.includes('List')?[]:undefined)
      return async(...args)=>{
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
  await show(id('record-row').nth(3))
  await hide(id('key-initializing'))
  await hide(indicator)
  assert.equal((await send('KeyDesktopStatus')).initializing,false)
  assert.equal(report.calls.filter(c=>c.path==='POST /api/login').length,1)
}
let ids,names
async function batch(action,count,failIndex=-1) {
  const start=await page.evaluate(()=>window.smoke.calls.length)
  const creating=action==='create'
  const label=creating?'创建':'打开'
  const method=creating?'KeyDesktopCreate':'KeyDesktopOpen'
  await id('bulk-ant-'+action).click()
  await show(id('batch-ant-dialog'))
  for(let i=0;i<count;i++){
    await page.waitForFunction(()=>!!window.smoke.finish)
    await showing(id('batch-ant-current'),names[i])
    if (count===1) await btn('完成当前实例后停止').click()
    await page.evaluate(ok=>window.smoke.finish(ok),i!==failIndex)
    const result=id('batch-ant-results').locator('li').nth(i)
    await showing(result,names[i])
    await showing(result,i===failIndex?'测试实例操作失败':'已'+label)
  }
  await hide(id('batch-ant-current'))
  const failed=failIndex<0?0:1
  await showing(id('batch-ant-progress'),'共 3 条 · 已'+label+' '+(count-failed)+' 条 · 失败 '+failed+' 条')
  if (count===1) await showing(id('batch-ant-dialog'),'剩余 2 条未处理')
  const calls=await page.evaluate(start=>window.smoke.calls.slice(start),start)
  assert.deepEqual(calls,ids.slice(0,count).map((id,i)=>({method,id,success:i!==failIndex})))
  assert.equal(await page.evaluate(()=>window.smoke.overlap),false)
  await shot('batch-'+(count===1?'stop':action))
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
  await step('批量创建逐条调度，中间失败后继续，跳过未勾选项',async()=>{
    const records=JSON.parse((await send('KeyDesktopRequest',['GET','/api/records',''])).body).items
    const rows=await id('record-row').evaluateAll(xs=>xs.map(x=>x.dataset.username))
    assert.equal(rows.length,4)
    const picks=[0,2,3]
    names=picks.map(i=>rows[i])
    ids=names.map(name=>records.find(r=>r.username===name).id)
    assert.equal(new Set(ids).size,3)
    for(const i of [3,0,2]) await id('record-row').nth(i).getByTestId('pick-row').check()
    await batch('create',3,1)
  })
  await step('批量打开，成功项触发运行状态，失败项保持原状',async()=>{
    await batch('open',3,1)
    assert.equal(await page.evaluate(()=>window.smoke.opens),2)
    for(const i of [0,3]) await showing(id('record-row').nth(i).getByTestId('record-ant'),'运行中')
    for(const i of [1,2]) await showing(id('record-row').nth(i).getByTestId('record-ant'),'打开')
    await shot('running')
  })
  await step('批量处理中停止，仅完成当前实例',()=>batch('create',1))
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
      const {writes,exit,calls:dispatch}=window.smoke
      return {writes,exit,dispatch}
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
