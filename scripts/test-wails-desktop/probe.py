"""Read accessibility and actual rendered window pixels on the sandbox's private X server."""
import gi, json, pathlib, subprocess, sys, time
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi as A
from PIL import Image

pid = int(sys.argv[1])
A.init()
desktop = A.get_desktop(0)
report = []

def check(condition, message):
    if not condition:
        raise AssertionError(message)

def wait(fn, reason, seconds=8):
    until = time.monotonic()+seconds
    while time.monotonic() < until:
        value=fn()
        if value:
            return value
        time.sleep(.15)
    print("timeout", [(r,n) for r,n,_ in nodes()][:70])
    raise AssertionError("Timed out: "+reason)

def x(*args, required=True):
    return subprocess.run(["xdotool", *map(str,args)],check=required,capture_output=True,text=True).stdout.strip()

def children(obj):
    return [obj.get_child_at_index(i) for i in range(obj.get_child_count())]

def nodes():
    queue=[o for o in children(desktop) if o and o.get_process_id()==pid]
    result=[]
    while queue and len(result)<1500:
        obj=queue.pop(0)
        if not obj:
            continue
        try:
            role, name=obj.get_role_name(), obj.get_name() or ""
            if role in ("heading","button","link","entry","password text","dialog","document web","frame","switch","check box","paragraph","label","section"):
                if name:
                    result.append((role,name.strip(),obj))
            queue.extend(children(obj))
        except Exception:
            continue
    return result

def find(role, title):
    for r,n,obj in nodes():
        if (role==r or role=="*") and title in n:
            return obj
    return None

def locate(role, title):
    return wait(lambda:find(role,title), role+" "+title)

def click(role, title):
    obj=locate(role,title)
    box=obj.get_extents(A.CoordType.SCREEN)
    check(box.width>1 and box.height>1 and box.x>=0 and box.y>=0, "not visible "+title)
    print("click",title,box.x,box.y,box.width,box.height)
    x("mousemove",box.x+box.width//2,box.y+box.height//2,"click",1)
    time.sleep(.42)

def geometry():
    d=dict(line.split("=",1) for line in x("getwindowgeometry","--shell",win).splitlines())
    return (int(d["WIDTH"]),int(d["HEIGHT"]))

def resize(w,h):
    x("windowsize","--sync",win,w,h)
    x("windowmove",win,80,60)
    wait(lambda:geometry()==(w,h),"window size")
    time.sleep(.25)

def shot(name, required=()):
    time.sleep(.35)
    for role, title in required:
        locate(role,title)
    items=nodes()
    visible=[(role,label[:150]) for role,label,_ in items]
    pathlib.Path(name+".ax.json").write_text(json.dumps(visible,ensure_ascii=False,indent=2))
    print(name," | ".join(f"{r}={n}" for r,n in visible if r in ('heading','dialog','button','entry') and len(n)<29)[:850])
    subprocess.run(["magick","import","-window",win,"-strip",name+".png"],check=True)
    img=Image.open(name+".png").convert('RGB')
    check(img.size==geometry(),"window capture size")
    check(img.getcolors(100) is None,"blank image")
    report.append(dict(name=name,size=img.size,controls=len(items),expect=required))
    pathlib.Path("summary.json").write_text(json.dumps(report,indent=2,ensure_ascii=False))
    for r,n in required:
        check(any(a==r and n in b for a,b in visible),"missing "+r+" "+n)
    return img.convert('L').resize((1,1)).getpixel((0,0))

win=wait(lambda:x("search","--onlyvisible","--pid",pid,required=False),"main window").splitlines()[0]
print("main",x("getwindowname",win),geometry())
lock=json.loads(pathlib.Path("app/app-instance.lock").read_text())
check(lock["pid"]==pid and lock["addr"].startswith("127.0.0.1:"),"unexpected local activation endpoint")
check(x("getwindowname",win)=="Ant Browser","window title")
check(geometry()==(1750,1000),"default geometry")
x("windowactivate","--sync",win)
time.sleep(2)
locate("button","登录")
locate("entry","用户名")
required=[("heading","登录 KeyPouch"),("entry","用户名"),("password text","密码"),("button","登录"),("button","未登录")]
required.extend(("link",name) for name in ["账号列表","实例列表","同步中心","自动化脚本","内核管理","插件包管理","代理池配置","默认书签","系统设置","备份与恢复","文档中心","日志查看","通知"])
version=pathlib.Path("version.txt").read_text().strip()
check("应用版本: "+version in pathlib.Path("app.log").read_text(),"binary version")
required.append(("heading","登录 KeyPouch v"+version))
shot("01-welcome",required)
x("key","alt+F10")
wait(lambda:geometry()[0]>1750 and geometry()[1]>1000,"maximize")
shot("01b-maximized",required)
x("key","alt+F10")
wait(lambda:geometry()==(1750,1000),"unmaximize")
x("windowminimize","--sync",win)
wait(lambda:not x("search","--onlyvisible","--pid",pid,required=False),"minimize")
with open("second.log","w") as stream:
    subprocess.run(["/project/app/ant-chrome"],stdout=stream,stderr=subprocess.STDOUT,check=True,timeout=10)
wait(lambda:win in x("search","--onlyvisible","--pid",pid,required=False).splitlines(),"secondary activation")
print("maximize, restore, minimize, secondary activation OK")
check(lock==json.loads(pathlib.Path("app/app-instance.lock").read_text()),"secondary launch changed lock")
check("检测到已有应用实例" in pathlib.Path("second.log").read_text(),"secondary launcher did not signal primary")
x("windowactivate","--sync",win)
resize(1200,700)
shot("02-small",required)
click("link","实例列表")
shot("03-instances",[("heading","实例列表"),("button","新建配置"),("button","回收站"),("button","启动")])
x("key","ctrl+k")
time.sleep(.3)
shot("04-search",[("heading","快速启动浏览器"),("entry","搜索启动实例")])
x("key","Escape")
time.sleep(.7)
wait(lambda:not find("heading","快速启动浏览器"),"Escape dismissed search")
resize(1440,900)
pages=[
    ("自动化脚本","automation",[("heading","脚本管理"),("button","新建脚本")]),
    ("内核管理","cores",[("heading","内核管理"),("button","扫描内核")]),
    ("插件包管理","extensions",[("heading","插件包管理"),("button","导入目录")]),
    ("代理池配置","proxies",[("heading","代理池配置"),("button","虚拟节点"),("button","检测IP健康")]),
    ("默认书签","bookmarks",[("heading","默认书签"),("button","手动同步")]),
    ("系统设置","settings",[("heading","系统设置"),("entry","KeyPouch 站点地址"),("button","浅色"),("button","深色")]),
    ("备份与恢复","backup",[("button","渠道"),("button","定时"),("button","导入")]),
    ("文档中心","docs",[("heading","使用教程"),("heading","应用内路径")]),
    ("日志查看","logs",[("heading","日志查看"),("button","前端操作")]),
    ("通知","notifications",[("heading","通知中心")]),
    ("同步中心","sync",[("heading","同步中心"),("heading","请先登录 Key")]),
    ("账号列表","home",required)
]
for n,(title,label,markers) in enumerate(pages,start=5):
    click("link",title)
    light=shot("%02d-%s"%(n,label),markers)
    if label=="settings":
        entry=locate("entry","KeyPouch 站点地址")
        value=A.Text.get_text(entry,0,-1)
        attrs=entry.get_attributes()
        print("site entry",repr(value),attrs)
        check(value=="" and "http://127.0.0.1:1" in attrs.values(),"unexpected KeyPouch site")
        click("button","深色")
        dark=shot("10b-dark",markers)
        click("button","浅色")
        restored=shot("10c-light",markers)
        check(light-dark>75 and abs(light-restored)<10,"theme colours did not change or restore")
click("button","关闭窗口")
shot("17-close",[("dialog","关闭窗口确认"),("button","仅退出应用")])
x("key","Escape")
wait(lambda:not find("dialog","关闭窗口确认"),"Escape dismissed close dialog")
time.sleep(.4)
shot("18-cancel",required)
click("button","关闭窗口")
click("button","仅退出应用")
wait(lambda:not x("search","--onlyvisible","--pid",pid,required=False),"native close")
print("OK")
