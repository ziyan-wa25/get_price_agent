/* Shared interaction layer for the web app and spreadsheet editor. */
window.WorkUI = (() => {
  'use strict';
  function node(tag,cls,text) {
    const n=document.createElement(tag);
    n.className=cls;
    if(text!=null)n.textContent=text;
    return n;
  }
  const tray=node('div','notice-tray');
  tray.setAttribute('aria-label','操作通知');
  document.body.append(tray);
  function notice(message) {
    const text=String(message || '操作未完成，请稍后重试');
    const tone=/失败|错误|异常|失效|中止|无法|超时|未授权|不允许|不能|不一致|重复|无权/.test(text)?'error':
      /^(已|保存成功|导入完成|修改成功|复制成功|总表已)/.test(text)?'ok':'info';
    const card=node('div','work-notice '+tone);
    card.setAttribute('role',tone==='error'?'alert':'status');
    const mark=node('span','notice-icon',tone==='ok'?'✓':tone==='error'?'!':'i');
    mark.setAttribute('aria-hidden','true');
    const close=node('button','notice-close','×');
    close.setAttribute('aria-label','关闭通知');
    card.append(mark,node('div','notice-body',text),close);
    tray.prepend(card);
    while(tray.childElementCount>4) tray.lastElementChild.remove();
    let timer;
    function dismiss(){clearTimeout(timer);card.remove();}
    function schedule(){
      clearTimeout(timer);
      if(text.length<130)timer=setTimeout(dismiss,tone==='ok'?3500:8000);
    }
    close.onclick=dismiss;
    card.onmouseenter=card.onfocusin=()=>clearTimeout(timer);
    card.onmouseleave=card.onfocusout=schedule;
    schedule();
  }

  // The page underneath stays mounted. Dismissal never approves a pending write.
  let pending=null;
  function ask(label,message,options={}) {
    const {danger=false,initial=null,cancel='取消'}=options;
    if(pending)return Promise.resolve(false);
    return new Promise(resolve=>{
      const dialog=node('dialog','work-question'+(danger?' danger':''));
      const title=node('h2','',label);
      const desc=node('p','',message);
      title.id='work-question-title';
      desc.id='work-question-body';
      dialog.setAttribute('aria-labelledby',title.id);
      dialog.setAttribute('aria-describedby',desc.id);
      const form=node('form','');
      const badge=node('span','question-icon',danger?'!':'?');
      badge.setAttribute('aria-hidden','true');
      const head=node('div','question-head');
      head.append(badge,title);
      form.append(head,desc);
      let field;
      if(initial!==null) {
        field=node('input','question-input');
        field.type='number'; field.min='1'; field.max='1000'; field.step='1';
        field.inputMode='numeric'; field.required=true; field.value=String(initial);
        field.setAttribute('aria-label','插入行数');
        form.append(field);
      }
      const foot=node('div','question-actions');
      const no=node('button','ui-action',cancel);
      const yes=node('button','ui-action primary',label);
      no.type='button'; yes.type='submit';
      foot.append(no,yes);
      form.append(foot);
      dialog.append(form);
      document.body.append(dialog);
      const previous=document.activeElement;
      function finish(value) {
        if(pending!==finish)return;
        pending=null;
        if(dialog.open && dialog.close) dialog.close();
        dialog.remove();
        if(previous?.isConnected && document.activeElement!==previous)previous.focus({preventScroll:true});
        resolve(value);
      }
      pending=finish;
      dialog.oncancel=e=>{e.preventDefault();finish(false);};
      dialog.onclose=()=>finish(false);
      no.onclick=()=>finish(options.cancelValue ?? false);
      form.onsubmit=e=>{e.preventDefault();finish(field?field.valueAsNumber:true);};
      if(dialog.showModal)dialog.showModal();
      else dialog.setAttribute('open','');
      (field || no).focus();
      field?.select();
    });
  }
  function reset() {
    pending?.(false);
    tray.replaceChildren();
  }

  function skeleton(kind='table',count=7) {
    const box=node('div','loading-skeleton sk-'+kind);
    box.setAttribute('role','status');
    box.setAttribute('aria-label','正在加载');
    for(let i=0;i<count;i++){
      const row=node('div','sk-row');
      for(let j=0;j<(kind==='table'?5:2);j++) row.append(node('span',''));
      box.append(row);
    }
    return box;
  }
  return {notice,ask,reset,skeleton};
})();
