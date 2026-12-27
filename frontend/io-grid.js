/* 出入库表格：原表下标在一次编辑中固定，显示行号随插删改变。
 * 新行 before 指向原表位置，尾部自动补出的空白格不参与保存。 */
window.IoGrid = (() => {
  'use strict';
  const seqCol = h => /序号|第.{0,4}个/.test(h);
  const qtyCol = h => /数量|件数|合计/.test(h);
  const dateCol = h => /日期|时间/.test(h);
  const serialCol = h => /^(?:s\/?n|序列号|产品序列号)$/i.test(String(h).trim());
  const id = () => globalThis.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2);
  const hasValues = (row, seq) => row.explicit || row.v.some((v,i) => i !== seq && String(v ?? '').trim());
  const hasChanges = d => d.dirty.size || d.deleted.size || d.added.some(row => hasValues(row,d.seq));
  function payload(d) {
    return {
      updates:Array.from(d.dirty, ([idx,values]) => ({idx,values})),
      deletes:[...d.deleted],
      inserts:d.added.filter(row => hasValues(row,d.seq)).map(({before,v}) => ({before,values:v}))
    };
  }
  const snapshot = d => JSON.stringify({dirty:[...d.dirty],deleted:[...d.deleted],added:d.added,anchor:d.anchor});
  function restore(d, source) {
    const state = JSON.parse(source);
    d.dirty = new Map(state.dirty);
    d.deleted = new Set(state.deleted);
    d.added = state.added;
    d.anchor = state.anchor;
  }
  async function createDraft(sheet, username, api, modern) {
    const key = 'io-draft:' + JSON.stringify([api,username,sheet.id]);
    const d = {key,modern,sheetId:sheet.id,baseVersion:sheet.version || 0,hasLock:true,total:Number(sheet.rowCount),
      seq:sheet.columns.findIndex(seqCol),dirty:new Map(),deleted:new Set(),added:[],undo:[],redo:[],requestId:id()};
    try {
      const saved = JSON.parse(sessionStorage.getItem(key));
      if (saved) {
        if (saved.version === d.baseVersion && saved.total === d.total && saved.modern === modern &&
            Date.now()-saved.time < 86400000) {
          const choice = await WorkUI.ask('恢复草稿','检测到本标签页中未保存的出入库修改，恢复本次草稿吗？',
            {cancel:'放弃草稿',cancelValue:'discard'});
          if (choice === false) return null;
          if (choice === 'discard') { forget(d); return d; }
          restore(d,saved.data);
          d.requestId = saved.requestId;
          d.acceptDuplicateSN = saved.acceptDuplicateSN;
        } else sessionStorage.removeItem(key);
      }
    } catch { /* 无可用的同版本草稿 */ }
    return d;
  }
  function forget(d) {
    clearTimeout(d.timer);
    try { sessionStorage.removeItem(d.key); } catch {}
  }
  function persist(d) {
    clearTimeout(d.timer);
    if (!hasChanges(d)) return forget(d);
    try {
      sessionStorage.setItem(d.key, JSON.stringify({version:d.baseVersion,total:d.total,modern:d.modern,time:Date.now(),
        requestId:d.requestId,acceptDuplicateSN:d.acceptDuplicateSN,data:snapshot(d)}));
    } catch {
      forget(d);
      if (!d.warned) d.warn?.('浏览器无法暂存草稿，请在刷新前保存');
      d.warned = true;
    }
  }

  // Excel 的文本格式：列用制表符，行用 CRLF，含换行或引号的字段用双引号包裹。
  function encode(rows) {
    return rows.map(row => row.map(s => /[\t\r\n"]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s).join('\t')).join('\r\n');
  }
  function decode(text) {
    const rows = [], s = text.replace(/\r\n?/g,'\n').replace(/\n$/,'');
    let row = [], value = '', quoted = false;
    for (let i=0; i<s.length; i++) {
      const ch = s[i];
      if (quoted) {
        if (ch !== '"') value += ch;
        else if (s[i+1] === '"') { value += '"'; i++; }
        else quoted = false;
      } else if (ch === '"' && !value && s.indexOf('"',i+1) >= 0) quoted = true;
      else if (ch === '\t' || ch === '\n') {
        row.push(value); value = '';
        if (ch === '\n') { rows.push(row); row = []; }
      } else value += ch;
    }
    if (quoted) throw Error('粘贴内容的引号未闭合，请检查原表');
    row.push(value); rows.push(row);
    return rows;
  }
  // 同时提供纯文本和 Excel HTML。长序列号、前导零和 8/1 都按文本保留。
  function asHtml(rows) {
    const esc = s => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/\r?\n/g,'<br style="mso-data-placement:same-cell">');
    return '<table>' + rows.map(row => '<tr>' + row.map(v =>
      '<td style="mso-number-format:\'\\@\';white-space:pre">' + esc(v) + '</td>').join('') + '</tr>').join('') + '</table>';
  }
  function parseQty(text) {
    const m = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g,'').trim().match(/^(\d+)\s*[*×]$/);
    return m ? Number(m[1]) : null;
  }

  function mount({wrap,bar,sheet,win,draft:d,cols,remark,user,today,trimDate,remarkText,pickDate,pickName,names,locate,toast,el}) {
    const table = el('table','stock-table io-table io-grid');
    const head = table.createTHead().insertRow();
    const body = table.createTBody();
    const status = el('span','io-selection-status');
    status.setAttribute('role','status');
    wrap.tabIndex = 0;
    wrap.setAttribute('aria-label',sheet.name + '，拖选单元格后按 Ctrl+C 复制');
    wrap.append(table);
    const date = cols.findIndex(dateCol), sn = cols.findIndex(serialCol), seq = cols.findIndex(seqCol);
    const owner = /物流单号/.test(sheet.name) ? cols.findIndex(h=>h==='备注') : -1;
    const last = cols.length-1;
    const classes = cols.map((h,i)=>i===remark?'io-remark-cell':dateCol(h)?'io-col-date':serialCol(h)?'io-serial':seqCol(h)?'io-col-sn':'');
    const corner = el('th','io-number','行号');
    corner.title = '选择已加载的所有行';
    head.append(corner);
    const sizesKey = 'io-widths:' + JSON.stringify([user,sheet.name,cols]);
    let widths = [];
    try { widths = JSON.parse(localStorage.getItem(sizesKey)) || []; } catch {}
    const colgroup = document.createElement('colgroup');
    table.insertBefore(colgroup,table.firstChild);
    colgroup.append(document.createElement('col'));
    function applyWidths() {
      if (!Array.isArray(widths) || widths.length !== cols.length || !widths.every(w=>Number.isFinite(w) && w>=48 && w<=1800)) return;
      table.style.tableLayout = 'fixed';
      table.classList.add('io-sized');
      table.style.width = (64 + widths.reduce((a,b)=>a+b,0)) + 'px';
      widths.forEach((n,i)=>colgroup.children[i+1].style.width = n+'px');
    }
    cols.forEach((label,i)=>{
      colgroup.append(document.createElement('col'));
      const th = el('th',classes[i],label);
      const grip = el('span','io-width-grip');
      grip.title = '拖动调整列宽，双击恢复默认列宽';
      grip.onpointerdown = e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        widths = Array.from(head.cells).slice(1).map(cell => Math.min(1800, Math.max(48,cell.offsetWidth)));
        const base = widths[i];
        grip.setPointerCapture(e.pointerId);
        grip.onpointermove = ev => {
          widths[i] = Math.min(1800,Math.max(48,base+ev.clientX-e.clientX));
          applyWidths();
        };
        grip.onlostpointercapture = () => {
          grip.onpointermove = null;
          try { localStorage.setItem(sizesKey,JSON.stringify(widths)); } catch {}
        };
      };
      grip.ondblclick = () => {
        widths = [];
        table.style.width = table.style.tableLayout = '';
        table.classList.remove('io-sized');
        for (const col of colgroup.children) col.style.width = '';
        try { localStorage.removeItem(sizesKey); } catch {}
      };
      th.append(grip); head.append(th);
    });
    applyWidths();

    let start = null, end = null, whole = false, painted = [], lastTyped = null, lastTime = 0;
    const at = (r,c) => body.rows[r]?.cells[c+1];
    const rowOf = cell => cell.parentNode.sectionRowIndex;
    const column = cell => cell.cellIndex-1;
    const model = td => td.parentNode._record;
    const isNew = row => row.before !== undefined;
    const values = row => isNew(row) ? row.v : d?.dirty.get(row.idx) || row.base;
    const display = (v,c) => c === remark ? remarkText(v,c) : dateCol(cols[c]) ? trimDate(v[c]) : String(v[c] ?? '');
    const writable = c => c !== remark || remark < sheet.columns.length;
    const pad = (before,explicit=false) => ({ before,explicit,v:cols.map(()=> '') });
    const range = () => {
      if (!start || !end || !body.contains(start) || !body.contains(end)) return null;
      return {top:Math.min(rowOf(start),rowOf(end)), bottom:Math.max(rowOf(start),rowOf(end)),
        left:whole?0:Math.min(column(start),column(end)), right:whole?last:Math.max(column(start),column(end))};
    };
    const action = (label, fn, title) => {
      const btn = el('button','io-grid-action',label);
      btn.type='button'; btn.title=title || label;
      btn.onmousedown = e=>e.preventDefault();
      btn.onclick = fn;
      bar.append(btn); return btn;
    };
    const copyBtn = action('复制选区',()=>copy(false),'复制至 Excel 或聊天窗口 · Ctrl+C');
    let undoBtn, redoBtn, addBtn, removeBtn;
    if (d) {
      d.warn = toast;
      if (d.modern) {
        addBtn = action('插入行',()=>insert(false),'在选中行上方插入，右键行号可选择方向与行数');
        removeBtn = action('删除行',removeRows,'删除选中行，保存前可撤销');
        removeBtn.classList.add('danger');
      } else bar.append(el('span','stock-hint','插行和删行需更新云函数'));
      undoBtn = action('撤销',()=>historyMove(false),'撤销 · Ctrl+Z');
      redoBtn = action('重做',()=>historyMove(true),'重做 · Ctrl+Y');
    }
    function syncStatus() {
      const rect = range();
      copyBtn.disabled = !rect;
      if (addBtn) addBtn.disabled = removeBtn.disabled = !rect;
      if (undoBtn) { undoBtn.disabled = !d.undo.length; redoBtn.disabled = !d.redo.length; }
      const info = [];
      if (rect) info.push((rect.bottom-rect.top+1)+' 行 × '+(rect.right-rect.left+1)+' 列');
      if (d && hasChanges(d)) {
        const n = d.added.filter(row=>hasValues(row,seq)).length;
        info.push('待保存：新增 '+n+'，修改 '+d.dirty.size+'，删除 '+d.deleted.size);
      }
      status.textContent = info.join(' · ') || (d?'右键行号操作，按 Enter 向下录入':'拖动选区，按 Ctrl+C 复制');
    }
    function select(a,b=a,rows=false) {
      if (a===start && b===end && rows===whole) return;
      for (const cell of painted) cell.classList.remove('io-selected','io-first','io-last','io-top','io-bottom','io-whole');
      painted = [];
      start=a; end=b; whole=rows;
      const rect = range();
      if (rect) {
        const {top,bottom,left,right} = rect;
        for (let i=top; i<=bottom; i++) {
          const tr = body.rows[i];
          if (rows) { tr.cells[0].classList.add('io-whole'); painted.push(tr.cells[0]); }
          for (let j=left;j<=right;j++) {
            const cell = tr.cells[j+1];
            cell.classList.add('io-selected');
            if (i===top) cell.classList.add('io-top');
            if (i===bottom) cell.classList.add('io-bottom');
            if (j===left) cell.classList.add('io-first');
            if (j===right) cell.classList.add('io-last');
            painted.push(cell);
          }
        }
      }
      syncStatus();
    }
    function selectAll() {
      if (body.rows.length) select(at(0,0),at(body.rows.length-1,last),true);
    }
    corner.onclick = () => { wrap.focus({preventScroll:true}); selectAll(); };
    function matrix(allColumns=false) {
      const rect=range();
      if (!rect) return [];
      const rows=[];
      for (let i=rect.top;i<=rect.bottom;i++) {
        const v=values(body.rows[i]._record);
        const row=[];
        for (let c=allColumns?0:rect.left;c<=(allColumns?last:rect.right);c++) row.push(display(v,c));
        rows.push(row);
      }
      return rows;
    }
    async function copy(allColumns) {
      const rows=matrix(allColumns);
      if (!rows.length) return;
      const text=encode(rows);
      try {
        if (navigator.clipboard?.write && window.ClipboardItem) {
          await navigator.clipboard.write([new ClipboardItem({
            'text/plain':new Blob([text],{type:'text/plain'}),
            'text/html':new Blob([asHtml(rows)],{type:'text/html'})
          })]);
        } else await navigator.clipboard.writeText(text);
        toast('已复制 '+rows.length+' 行 × '+rows[0].length+' 列');
      } catch {
        if (allColumns) {const r=range(); if(r) select(at(r.top,0),at(r.bottom,last),true);}
        wrap.focus({preventScroll:true});
        try { if (document.execCommand('copy')) return; } catch {}
        toast('浏览器未允许自动复制，请按 Ctrl+C');
      }
    }
    wrap.addEventListener('copy',e=>{
      if (!range() || !e.clipboardData || e.target.closest('input')) return;
      if (start===end && !whole && !window.getSelection().isCollapsed && start.contains(window.getSelection().anchorNode)) return;
      const rows=matrix();
      e.preventDefault();
      e.clipboardData.setData('text/plain',encode(rows));
      e.clipboardData.setData('text/html',asHtml(rows));
    });

    // 历史只保存改动及新增的行，连续打字合并成一次撤销。
    function checkpoint(cell) {
      const now=Date.now();
      if (!cell || cell!==lastTyped || now-lastTime>900 || d.redo.length) {
        const prev=snapshot(d);
        d.undo.push(prev);
        while (d.undo.length>1 && (d.undo.length>60 || d.undo.reduce((n,x)=>n+x.length,0)>3000000)) d.undo.shift();
      }
      lastTyped=cell; lastTime=now;
      d.redo=[];
    }
    function changed(row) {
      if (row) d.anchor=Math.max(0,Math.min(d.total-1,isNew(row)?row.before:row.idx));
      d.requestId=id();
      d.acceptDuplicateSN=false;
      clearTimeout(d.timer);
      d.timer=setTimeout(()=>persist(d),180);
      syncStatus();
    }
    function historyMove(forward) {
      const stack=forward?d.redo:d.undo;
      if (!stack.length) return;
      (forward?d.undo:d.redo).push(snapshot(d));
      lastTyped=null;
      restore(d,stack.pop());
      rebuild();
      changed();
    }
    function editValue(row,c,value) {
      const v=isNew(row)?row.v:(d.dirty.get(row.idx)||row.base.slice());
      if (c===remark && remarkText(v,c)===value) return;
      v[c]=value;
      if (c===remark) for (let k=c+1;k<v.length;k++) v[k]='';
      if (!isNew(row)) {
        if (v.every((x,i)=>x===(row.base[i]??''))) d.dirty.delete(row.idx);
        else d.dirty.set(row.idx,v);
      } else if (row.groupCol===c) {
        delete row.group;
        delete row.groupCol;
      }
    }
    function syncDate(row) {
      if (date<0 || !isNew(row)) return;
      const any=row.v.some((v,i)=>i!==seq && i!==date && String(v??'').trim());
      row.v[date]=any?(row.v[date] || today()):'';
    }
    function paintRow(tr,skip) {
      const row=tr._record, v=values(row);
      const fresh=isNew(row);
      tr.classList.toggle('io-inserted',fresh && row.explicit);
      for (let c=0;c<cols.length;c++) {
        const td=tr.cells[c+1], value=display(v,c);
        if (td!==skip && td.textContent!==value) td.textContent=value;
        td.classList.toggle('io-modified', fresh ? !!value && c!==seq : !!d?.dirty.has(row.idx) && value!==display(row.base,c));
      }
    }
    function warnDuplicate(td) {
      if (!d || sn<0 || column(td)!==sn || !body.contains(td)) return;
      const value=String(values(model(td))[sn]??'').trim().toUpperCase();
      const dup=value && Array.from(body.rows).some(tr=>tr!==td.parentNode && String(values(tr._record)[sn]??'').trim().toUpperCase()===value);
      td.classList.toggle('io-duplicate',!!dup);
      if (dup) toast('当前分表存在重复 SN：'+value);
    }
    function insertAt(row,after,items) {
      let pos;
      if (isNew(row)) pos=d.added.indexOf(row)+Number(after);
      else {
        const before=row.idx+Number(after);
        pos=d.added.findIndex(x=>after?x.before>=before:x.before>before);
        if (pos===-1) pos=d.added.length;
      }
      d.added.splice(pos,0,...items);
    }
    function commit(td) {
      if (!body.contains(td)) return;
      const row=model(td), c=column(td);
      const text=(td.innerText ?? td.textContent).replace(/\r\n/g,'\n').replace(/\n$/,'');
      if (text===display(values(row),c)) return;
      const n=isNew(row) && qtyCol(cols[c]) ? parseQty(text) : null;
      if (n!==null) {
        if (n<1 || n>200 || row.group && row.groupCol===c) {
          if (!row.group) {editValue(row,c,'');changed(row);}
          syncDate(row);
          paintRow(td.parentNode);
          toast('请在空白数量格中输入 1 至 200 加星号');
          return;
        }
        // 不将半成品数字作为单独一步保存在拆分后的撤销记录中。
        checkpoint(lastTyped===td?td:null);
        lastTyped=null;
        const group=id(), dateValue=row.v[date] || today();
        const extra=[], frag=document.createDocumentFragment();
        for (let i=1;i<=n;i++) {
          const item=i===1?row:pad(row.before);
          item.group=group; item.groupCol=c;
          item.v[c]=n+'/'+i;
          if (date>=0) item.v[date]=dateValue;
          if (i>1) { extra.push(item); frag.append(buildRow(item)); }
        }
        insertAt(row,true,extra);
        td.parentNode.after(frag);
        paintRow(td.parentNode);
        renumber();
      } else if (isNew(row) && row.group && c===row.groupCol && !text.trim()) {
        checkpoint();
        const group=row.group;
        for (const tr of body.rows) {
          const item=tr._record;
          if (item.group!==group) continue;
          editValue(item,c,''); syncDate(item); paintRow(tr);
        }
      } else {
        checkpoint(td);
        editValue(row,c,text);
        if (c!==date) syncDate(row);
        paintRow(td.parentNode,td);
      }
      changed(row);
    }
    function buildRow(row) {
      const tr=el('tr',isNew(row)?'io-new-row':'');
      tr._record=row;
      if (isNew(row)) tr._ioNewVals=row.v;
      const h=el('th','io-number');
      h.scope='row';
      h.title=d?.modern?'点击选中整行，右键可插入或删除':'点击选中整行，拖动选择多行';
      tr.append(h);
      if (locate) {
        tr.classList.add('io-result');
        tr.title='单击查看原表位置，拖动选择区域';
        tr.tabIndex=0;
      }
      if (!isNew(row) && (row.idx===win.context?.idx || row.idx===win.anchor || row.idx===win.restore?.idx)) tr.classList.add('io-located');
      cols.forEach((label,c)=>{
        const td=el('td',classes[c]);
        tr.append(td);
        if (!d || !writable(c)) return;
        if (dateCol(label)) {
          td.classList.add('io-date-cell');
          td.onclick=()=>pickDate(td,()=>commit(td));
        } else if (c===owner) {
          td.classList.add('io-name-cell');
          td.onclick=()=>pickName(td,names,()=>commit(td));
        } else {
          td.setAttribute('contenteditable','true');
          td.spellcheck=false;
          let composing=false;
          td.addEventListener('compositionstart',()=>{composing=true;});
          td.addEventListener('compositionend',()=>{composing=false;commit(td);});
          td.oninput=e=>{if(!composing && !e.isComposing) commit(td);};
          td.onblur=()=>{
            lastTyped=null;
            if (!composing && body.contains(td)) warnDuplicate(td);
          };
        }
      });
      paintRow(tr);
      return tr;
    }

    const atTail=()=>win.from+win.rows.length===win.total;
    function addPads(n) {
      if (!d || !atTail()) return;
      const frag=document.createDocumentFragment();
      for (let j=0;j<n;j++) {
        const item=pad(win.total);
        d.added.push(item); frag.append(buildRow(item));
      }
      body.append(frag);
      renumber();
    }
    function ensureSpace() {
      if (!d || !atTail()) return;
      let n=0;
      for (let i=d.added.length-1;i>=0 && n<5;i--) {
        if (d.added[i].before!==win.total || hasValues(d.added[i],seq)) break;
        n++;
      }
      if (n===0) addPads(5);
    }
    function renumber() {
      let n=win.from;
      if (d) {
        for (const i of d.deleted) if (i<win.from) n--;
        for (const item of d.added) if (item.before<win.from) n++;
      }
      // 序号属于原表数据，只为尾部新增行自动续号；左侧行号永远不写入表内。
      const prior=win.rows.at(-1)?.v?.[seq];
      let auto=d && seq>=0 && atTail() && /^\d+$/.test(prior) ? Number(prior)+1 : null;
      for (const tr of body.rows) {
        const row=tr._record;
        const label=String(win.filtered ? row.idx+1 : ++n);
        if (tr.cells[0].textContent!==label) tr.cells[0].textContent=label;
        if (auto!==null && row.before===win.total) {
          if (!row.v[seq] || row.v[seq]===row.auto) {
            row.auto=row.v[seq]=String(auto);
            tr.cells[seq+1].textContent=row.auto;
          }
          auto++;
        }
      }
    }
    function extend(rows,from,up) {
      const frag=document.createDocumentFragment();
      const stop=from+rows.length;
      const additions=new Map();
      // 首次绘制包含尾边界的插入行，连续扩展时相邻窗口共享的锚点只渲染一次。
      const extending = body.rows.length>0;
      if (d) for (const row of d.added) {
        if (row.before<from || row.before>stop || (extending && row.before===(up?stop:from))) continue;
        if (!additions.has(row.before)) additions.set(row.before,[]);
        additions.get(row.before).push(row);
      }
      for (let i=from;i<=stop;i++) {
        for (const item of additions.get(i)||[]) frag.append(buildRow(item));
        if (i===stop || d?.deleted.has(i)) continue;
        const r=rows[i-from];
        frag.append(buildRow({idx:win.filtered?r.idx:i,base:r.v||[]}));
      }
      if (up) body.prepend(frag); else body.append(frag);
      renumber();
      ensureSpace();
      syncStatus();
    }
    function rebuild(focusRow,focusCol=0) {
      const scroll=wrap.scrollTop, x=wrap.scrollLeft;
      const rect=range();
      select(null);
      body.replaceChildren();
      extend(win.rows,win.from,false);
      wrap.scrollTop=scroll; wrap.scrollLeft=x;
      const r=focusRow ?? rect?.top;
      if (r!=null && body.rows.length) {
        const td=at(Math.min(r,body.rows.length-1),focusRow==null?rect.left:focusCol);
        select(td);
        wrap.focus({preventScroll:true});
        td.scrollIntoView?.({block:'nearest',inline:'nearest'});
      }
    }
    async function insert(after,ask=false) {
      const r=range();
      if (!r || !d?.modern) return;
      const number=r.bottom-r.top+1;
      const selected=body.rows[after?r.bottom:r.top];
      const count=ask ? await WorkUI.ask('插入行','请输入插入行数（1 至 1000）',{initial:number}) : number;
      if (!count) return;
      if (!Number.isInteger(count)||count<1||count>1000) return toast('每次可插入 1 至 1000 行');
      if (!wrap.isConnected || !selected.isConnected) return;
      const anchor=selected._record;
      const before=isNew(anchor)?anchor.before:anchor.idx+Number(after);
      const fresh=Array.from({length:count},()=>pad(before,true));
      checkpoint();
      insertAt(anchor,after,fresh);
      changed(fresh[0]);
      rebuild(selected.sectionRowIndex+Number(after),r.left);
    }
    async function removeRows() {
      const r=range();
      if (!d?.modern || !r) return;
      const deleting=Array.from(body.rows).slice(r.top,r.bottom+1).map(tr=>tr._record);
      if (deleting.length>1000) return toast('每次最多删除 1000 行');
      if (deleting.some(row=>!isNew(row) || hasValues(row,seq)) &&
          !await WorkUI.ask('删除所选行','删除选中的 '+deleting.length+' 行？保存前可撤销。',{danger:true})) return;
      if (!wrap.isConnected) return;
      checkpoint();
      const gone=new Set(deleting);
      for (const row of deleting) if (!isNew(row)) {
        d.deleted.add(row.idx); d.dirty.delete(row.idx);
      }
      d.added=d.added.filter(item=>!gone.has(item));
      changed(deleting[0]);
      rebuild(r.top,r.left);
    }

    function focusCell(td,extendSelection=false) {
      if (!td) return;
      if (extendSelection) {
        wrap.focus({preventScroll:true});
        select(start||td,td,whole);
      } else {
        select(td);
        if (td.hasAttribute('contenteditable')) {
          td.focus({preventScroll:true});
          const selection=window.getSelection();
          selection.selectAllChildren(td);
          selection.collapseToEnd();
        } else wrap.focus({preventScroll:true});
      }
      td.scrollIntoView?.({block:'nearest',inline:'nearest'});
    }
    async function clearCells() {
      const r=range();
      if (!d || !r) return;
      if (r.bottom-r.top>=1000) return toast('每次最多清空 1000 行');
      const row=body.rows[r.top];
      if ((r.bottom>r.top || whole) && !await WorkUI.ask('清空内容','清空选区内容并保留行？保存前可撤销。',{danger:true})) return;
      if (!row.isConnected) return;
      r.bottom+=row.sectionRowIndex-r.top;
      r.top=row.sectionRowIndex;
      checkpoint();
      for (let i=r.top;i<=r.bottom;i++) {
        const tr=body.rows[i];
        for (let j=r.left;j<=r.right;j++) if(writable(j)) editValue(tr._record,j,'');
        if (date<r.left || date>r.right) syncDate(tr._record);
        paintRow(tr);
      }
      changed(body.rows[r.top]._record);
    }
    wrap.addEventListener('paste',async e=>{
      if (!d || !e.clipboardData || e.target.closest('input')) return;
      const td=e.target.closest('td');
      if (td && !range()) select(td);
      const r=range();
      if (!r) return;
      e.preventDefault();
      const raw=e.clipboardData.getData('text/plain');
      if (!raw) return;
      let data;
      try { data=decode(raw); } catch(err) {return toast(err.message);}
      const height=data.length, width=data[0].length;
      if (height>1000 || data.some(line=>line.length!==width || line.some(v=>v.length>500))) return toast('请检查列数，每次限 1000 行，每格限 500 字');
      if (r.left+width>cols.length || !writable(r.left+width-1)) return toast('粘贴超出分表列范围，未修改');
      if (!atTail() && r.top+height>body.rows.length) return toast('请先向下滚动加载目标行');
      if (owner>=r.left && owner<r.left+width && data.some(row=>row[owner-r.left] && !names.includes(row[owner-r.left]))) {
        return toast('物流备注只能填写名单中的姓名');
      }
      const origin=body.rows[r.top];
      const first=origin._record;
      if (isNew(first) && width===1 && height===1 && qtyCol(cols[r.left]) && parseQty(data[0][0])!==null) {
        const target=at(r.top,r.left); target.textContent=data[0][0]; commit(target); return;
      }
      if (height*width>1 && data.some((line,i)=>{
        const row=body.rows[r.top+i]?._record;
        return row && line.some((v,j)=>{const old=display(values(row),j+r.left);return old && old!==v && !(isNew(row)&&j+r.left===seq);});
      }) && !await WorkUI.ask('覆盖并粘贴','粘贴会覆盖已有内容，继续吗？',{danger:true})) return;
      if (!origin.isConnected) return;
      r.top=origin.sectionRowIndex;
      checkpoint();
      if (height+r.top>body.rows.length) addPads(height+r.top-body.rows.length);
      data.forEach((line,i)=>{
        const tr=body.rows[r.top+i];
        line.forEach((value,j)=>editValue(tr._record,j+r.left,value));
        if (date<r.left || date>=r.left+width) syncDate(tr._record);
        paintRow(tr);
      });
      select(at(r.top,r.left),at(r.top+height-1,r.left+width-1));
      changed(first);
      ensureSpace();
      if (sn>=r.left && sn<r.left+width) {
        const seen=new Set();
        for (const tr of body.rows) {
          const code=String(values(tr._record)[sn]??'').trim().toUpperCase();
          if (code && seen.has(code)) {toast('当前分表出现重复 SN：'+code);break;}
          seen.add(code);
        }
      }
    });
    wrap.addEventListener('keydown',e=>{
      if (e.isComposing || e.keyCode===229 || e.target.closest('input')) return;
      const mod=e.ctrlKey||e.metaKey, k=e.key.toLowerCase();
      if (mod && k==='a') { e.preventDefault(); selectAll(); return; }
      if (mod && d && (k==='z'||k==='y')) { e.preventDefault();historyMove(k==='y'||e.shiftKey);return; }
      if (k==='escape') { closeMenu();select(null);wrap.focus({preventScroll:true});return; }
      const current=e.target.closest('td');
      if (current && (!range() || current!==end && !whole && start===end)) select(current);
      const rect=range();
      if (!rect) return;
      if (d && k==='delete' && (whole || start!==end || !current)) { e.preventDefault();clearCells();return; }
      if (mod || e.altKey || (k==='enter' && e.shiftKey)) return;
      let r=rowOf(end), c=Math.max(0,column(end));
      if (k==='enter' && locate) { e.preventDefault();locate(model(end).idx);return; }
      if (k==='enter' && !current && d && end.onclick) { e.preventDefault();end.click();return; }
      if (k==='tab') {
        c+=e.shiftKey?-1:1;
        if(c>last){c=0;r++;} else if(c<0){c=last;r--;}
      } else if (k==='enter' || k==='arrowdown') r++;
      else if (k==='arrowup') r--;
      else if (k==='arrowleft' || k==='arrowright') {
        const sel=window.getSelection(), left=k==='arrowleft';
        if (current && !e.shiftKey && sel.isCollapsed && sel.anchorNode?.nodeType===3 &&
            (left?sel.anchorOffset>0:sel.anchorOffset<sel.anchorNode.length)) return;
        c+=left?-1:1;
      } else if ((k==='f2'||k==='enter') && d) { e.preventDefault(); focusCell(end);return; }
      else return;
      e.preventDefault();
      if (r===body.rows.length && d && atTail()) addPads(5);
      focusCell(at(r,c),e.shiftKey && k.startsWith('arrow'));
    });
    body.addEventListener('focusin',e=>{
      if (e.target.matches('td') && !drag) select(e.target);
    });

    // 选区只响应鼠标左键，保留触屏原生滚动。用单元格引用保持上翻时的锚点。
    let drag=null, suppressClick=false, frame=0, menu=null;
    function dragOver(cell) {
      if (!drag || !cell || !body.contains(cell)) return;
      if (cell===drag.prev || cell.tagName==='TH' && !drag.rows) return;
      drag.prev=cell;
      if (!drag.moved) {
        drag.moved=true;
        suppressClick=true;
        window.getSelection().removeAllRanges();
        wrap.focus({preventScroll:true});
      }
      select(drag.first,cell,drag.rows);
    }
    function autoScroll() {
      frame=0;
      if (!drag || !wrap.isConnected) return finishDrag();
      const box=wrap.getBoundingClientRect();
      const top=box.top+head.offsetHeight;
      const dx=drag.x<box.left+22?-16:drag.x>box.right-22?16:0;
      const dy=drag.y<top+16?-15:drag.y>box.bottom-22?15:0;
      if (!dx && !dy) return;
      wrap.scrollBy(dx,dy);
      const hovered=document.elementFromPoint(Math.min(box.right-22,Math.max(box.left+4,drag.x)),
        Math.min(box.bottom-22,Math.max(top+4,drag.y)));
      dragOver(hovered?.closest('td,th'));
      frame=requestAnimationFrame(autoScroll);
    }
    function onMove(e) {
      if (!drag || !(e.buttons&1)) return finishDrag();
      drag.x=e.clientX;drag.y=e.clientY;
      dragOver(e.target.closest('td,th'));
      if (drag.moved) e.preventDefault();
      if (!frame) frame=requestAnimationFrame(autoScroll);
    }
    function finishDrag() {
      drag=null;
      if (frame) cancelAnimationFrame(frame);
      frame=0;
      document.removeEventListener('mousemove',onMove);
      document.removeEventListener('mouseup',finishDrag);
      window.removeEventListener('blur',finishDrag);
    }
    body.addEventListener('mousedown',e=>{
      if (e.button!==0 || e.target.closest('input,.io-name-pop')) return;
      const cell=e.target.closest('td,th');
      if (!cell) return;
      finishDrag();
      const rows=cell.tagName==='TH';
      suppressClick=!!e.shiftKey;
      const first=e.shiftKey && start?start:cell;
      drag={first,rows:rows || first.tagName==='TH',prev:cell,moved:false};
      if (rows || e.shiftKey || !cell.hasAttribute('contenteditable')) {
        e.preventDefault();
        wrap.focus({preventScroll:true});
      }
      select(first,cell,rows || first.tagName==='TH');
      document.addEventListener('mousemove',onMove);
      document.addEventListener('mouseup',finishDrag);
      window.addEventListener('blur',finishDrag);
    });
    body.addEventListener('click',e=>{
      if (e.target.closest('input,.io-name-pop')) return;
      if (suppressClick) { e.preventDefault();e.stopPropagation();suppressClick=false;return; }
      const td=e.target.closest('td');
      if (td && locate) {e.stopPropagation();locate(model(td).idx);}
    },true);
    function closeMenu() {
      menu?.remove(); menu=null;
      document.removeEventListener('mousedown',outside,true);
      document.removeEventListener('keydown',escape);
      wrap.removeEventListener('scroll',closeMenu);
    }
    function outside(e) { if (!menu?.contains(e.target)) closeMenu(); }
    function escape(e) { if(e.key==='Escape') closeMenu(); }
    body.addEventListener('contextmenu',e=>{
      const cell=e.target.closest('td,th');
      if (!cell || e.target.closest('input,.io-name-pop')) return;
      e.preventDefault();
      closeMenu();
      const r=range(), i=rowOf(cell), c=column(cell);
      if (!r || i<r.top || i>r.bottom || c<0 && !whole || c>=0 && (c<r.left || c>r.right)) select(cell,cell,c<0);
      wrap.focus({preventScroll:true});
      menu=el('div','io-grid-menu');
      menu.setAttribute('role','menu');
      const item=(title,fn,cls='')=>{
        const btn=el('button',cls,title);
        btn.setAttribute('role','menuitem');
        btn.onclick=()=>{closeMenu();fn();};
        menu.append(btn);
      };
      item('复制选区',()=>copy(false));
      item('复制整行',()=>copy(true));
      if (d?.modern) {
        item('在上方插入行',()=>insert(false),'io-separator');
        item('在下方插入行',()=>insert(true));
        item('插入多行…',()=>insert(false,true));
        item('删除选中行',removeRows,'danger');
      }
      if (d) item('清空内容',clearCells,'io-separator');
      if (locate) item('查看原表位置',()=>locate(model(cell).idx));
      wrap.parentNode.append(menu);
      menu.style.left=Math.max(4,Math.min(e.clientX,innerWidth-menu.offsetWidth-8))+'px';
      menu.style.top=Math.max(4,Math.min(e.clientY,innerHeight-menu.offsetHeight-8))+'px';
      document.addEventListener('mousedown',outside,true);
      document.addEventListener('keydown',escape);
      wrap.addEventListener('scroll',closeMenu);
    });
    extend(win.rows,win.from,false);
    return {body,status,extend,ensureSpace};
  }
  return { mount, createDraft, hasChanges, payload, persist, forget, encode, decode };
})();
