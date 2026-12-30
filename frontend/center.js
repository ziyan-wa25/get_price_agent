// Only mounted for a signed-in administrator. Never persist financial details on this device.
window.mountAdminCenter=function({request,go,copy}){
  const hour=3600000;
  const node=(tag,cls,text)=>{
    const n=document.createElement(tag);n.className=cls;
    if(text!=null)n.textContent=text;
    return n;
  };
  function button(label,fn,cls=''){
    const b=node('button',cls,label);b.type='button';b.onclick=fn;return b;
  }
  const bell=button('',open,'ac-bell');
  bell.innerHTML='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M18 9a6 6 0 0 0-12 0c0 6-3 6-3 8h18c0-2-3-2-3-8M10 21h4M12 2v1"/></svg>';
  bell.title='消息中心与操作日志';
  const badge=node('span','ac-badge');
  bell.append(badge);
  document.querySelector('#work-date').before(bell);
  const panel=node('dialog','ac-panel');
  panel.setAttribute('aria-label','管理员消息与操作日志');
  document.body.append(panel);
  const tabs=node('div','ac-tabs'),filters=node('div','ac-filters'),list=node('div','ac-list'),foot=node('div','ac-foot');
  const info=node('div','ac-info'),search=node('input','ac-search');
  search.type='search';search.placeholder='搜索操作人、金额、客户或内容';search.setAttribute('aria-label',search.placeholder);
  const close=button('×',()=>panel.close(),'ac-close');close.setAttribute('aria-label','关闭');
  const refresh=button('刷新',()=>log?loadLogs():pull(true),'ac-refresh');
  const head=node('header','ac-head');
  const messages=button('消息中心',()=>switchView(false)),logs=button('操作日志',()=>switchView(true));
  tabs.append(messages,logs);
  head.append(tabs,refresh,close);
  panel.append(head,info,filters,list,foot);
  let alive=true,log=false,items=[],records=[],total=0,filter='全部',timestamp=0,next=0,timer,loading=false,error='',logError='',logBusy=false,gen=0,limit=40;
  let pending=new Set(),syncTimer,write=Promise.resolve();
  const date=t=>new Date(t+28800000).toISOString().slice(0,16).replace('T',' ');
  function updateBadge(){
    const count=items.filter(e=>!e.read).length;
    badge.textContent=count>99?'99+':count||'';
    bell.setAttribute('aria-label','消息中心，'+count+' 条未读');
  }
  function mark(e){
    if(e.read||log)return;
    e.read=true;pending.add(e.id);updateBadge();
    clearTimeout(syncTimer);syncTimer=setTimeout(sync,800);
  }
  function sync(){
    if(!pending.size)return write;
    const read=[...pending];pending.clear();
    write=write.then(()=>alive&&request({read})).catch(()=>{
      if(alive){read.forEach(id=>pending.add(id));WorkUI.notice('未读状态同步失败，刷新时重试');}
    });
    return write;
  }
  function schedule(){
    clearTimeout(timer);
    if(!alive||document.hidden)return;
    timer=setTimeout(()=>pull(false),Math.max(0,next-Date.now()));
  }
  function describe(err){
    return err.status===404?'云函数尚未更新，请部署新版后端后刷新。':'读取失败 · '+err.message;
  }
  async function pull(force){
    if(!alive||loading||(!force&&document.hidden))return;
    if(!force&&Date.now()<next)return schedule();
    loading=true;error='';
    if(panel.open&&!log)render();
    try{
      await sync();
      if(!alive)return;
      const data=await request({});
      if(!alive)return;
      items=data.items;
      for(const e of items)if(pending.has(e.id))e.read=true;
      timestamp=data.updated;updateBadge();
    }catch(err){error=describe(err);}
    finally{
      next=Date.now()+hour;loading=false;schedule();
      if(alive&&panel.open&&!log)render();
    }
  }
  async function loadLogs(more=false){
    const id=++gen;
    logBusy=true;logError='';
    if(!more){records=[];total=0;}
    render(more);
    try{
      const data=await request({log:true,q:search.value.trim(),offset:records.length});
      if(!alive||id!==gen)return;
      records=records.concat(data.items);total=data.total;
    }catch(err){if(id===gen)logError=describe(err);}
    finally{if(alive&&id===gen){logBusy=false;if(log)render(more);}}
  }
  function entry(e){
    const box=node('details','ac-entry'+(e.danger?' ac-danger':'')+(!log&&!e.read?' ac-new':''));
    const summary=node('summary','');
    const meta=node('div','ac-meta');
    meta.append(node('span','',e.by||e.type),node('time','',date(e.at)));
    const title=node('strong','',e.title);
    const preview=node('span','ac-preview',e.detail.split('\n').slice(0,2).join(' · '));
    summary.append(meta,title,preview);
    const detail=node('div','ac-detail'),actions=node('div','ac-actions');
    const copyBtn=button('复制内容',()=>copy(e.detail,copyBtn));
    actions.append(copyBtn);
    if(e.page)actions.append(button(e.page==='settings'?'打开设置':'前往业务页',()=>{panel.close();go(e);}));
    box.append(summary,detail,actions);
    box.ontoggle=async()=>{
      if(!box.open)return;
      mark(e);box.classList.remove('ac-new');
      if(e.more){
        copyBtn.disabled=true;detail.textContent='读取原始内容…';
        try{
          const data=await request({detail:e.id});
          if(!alive)return;
          e.detail=data.detail;e.more=false;copyBtn.disabled=false;
        }catch(err){detail.textContent=describe(err);return;}
      }
      detail.textContent=e.detail;
    };
    return box;
  }
  function render(keep=false){
    const position=keep?list.scrollTop:0;
    const busy=log?logBusy:loading;
    refresh.disabled=busy;refresh.textContent=busy?'更新中':'刷新';
    messages.classList.toggle('active',!log);logs.classList.toggle('active',log);
    info.textContent=log?'管理员操作 · 展开记录可查看并复制原始内容':(timestamp?'上次更新 '+date(timestamp):'消息中心')+' · 每小时更新';
    filters.replaceChildren();list.replaceChildren();foot.replaceChildren();
    if(log)filters.append(search,button('查询',()=>loadLogs()));
    else for(const name of ['全部','未读','业务动态','经营简报','系统提醒']){
      filters.append(button(name,()=>{filter=name;limit=40;render();},name===filter?'active':''));
    }
    const data=log?records:items.filter(e=>filter==='全部'||(filter==='未读'?!e.read:e.type===filter));
    const problem=log?logError:error;
    if(problem)list.append(node('div','ac-empty',problem));
    if(!data.length&&!problem)list.append(busy?WorkUI.skeleton('list',5):node('div','ac-empty',log?'暂无匹配的操作记录':filter==='未读'?'消息已全部读完':'暂无消息'));
    for(const e of log?data:data.slice(0,limit))list.appendChild(entry(e));
    if(log?records.length<total:data.length>limit){
      const more=button('加载更多',()=>{if(log)loadLogs(true);else{limit+=40;render(true);}},'ac-more');
      more.disabled=busy;list.append(more);
    }
    if(log)foot.append(node('span','','共 '+total+' 条 · 消息和日志合计保留最近 90 天，最多 2,000 条事件'));
    else{
      const read=button('全部已读',()=>{items.forEach(mark);sync();render();});
      const clear=button('清空消息',async()=>{
        if(!await WorkUI.ask('清空消息','清空当前账号的所有消息？操作日志仍会保留。',{danger:true})||!alive)return;
        const hidden=items.map(e=>e.id);
        try{
          await sync();if(!alive)return;
          await request({hidden});if(!alive)return;
          const old=new Set(hidden);items=items.filter(e=>!old.has(e.id));updateBadge();render();
        }catch(e){WorkUI.notice(e.message);}
      });
      read.disabled=!items.some(e=>!e.read)||busy;clear.disabled=!items.length||busy;
      foot.append(node('span','','共 '+data.length+' 条'),read,clear);
    }
    list.scrollTop=position;
  }
  function switchView(value){
    log=value;limit=40;
    if(log)loadLogs();else render();
  }
  function open(){panel.showModal();filter='全部';switchView(false);}
  panel.onclick=e=>{if(e.target===panel&&e.clientX<panel.getBoundingClientRect().left)panel.close();};
  panel.onclose=()=>{sync();search.value='';records=[];list.replaceChildren();};
  search.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)loadLogs();};
  search.onsearch=()=>{if(!search.value)loadLogs();};
  document.addEventListener('visibilitychange',schedule);
  updateBadge();schedule();
  return ()=>{
    alive=false;clearTimeout(timer);clearTimeout(syncTimer);
    document.removeEventListener('visibilitychange',schedule);
    panel.remove();bell.remove();
  };
};
