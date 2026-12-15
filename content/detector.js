/**
 * MCQ 检测器：把页面上的选择题抽取成结构化数据。
 * 暴露全局 window.__MCQ_DETECTOR__.collect() -> Question[]
 *
 * Question = {
 *   hash: string,
 *   stem: string,
 *   type: 'single' | 'multi' | 'numeric' | 'text',
 *   container: Element,
 *   options: [{ letter, text, input?, clickTarget }]
 * }
 */
(function () {
  'use strict';
  if (window.__MCQ_DETECTOR__) return;

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const MAX_STEM_LEN = 1500;
  const MAX_OPTION_LEN = 400;
  // 选项文本常见的前缀：A. / (B) / 3、 / D：
  const LETTER_PREFIX = /^\s*[（(\[]?\s*([A-Za-z]|\d{1,2})\s*[)）.．、\]:：]\s+?/;

  const elIds = new WeakMap();
  let elIdSeq = 0;
  function idFor(el) {
    if (!el) return 'null';
    if (!elIds.has(el)) elIds.set(el, 'e' + ++elIdSeq);
    return elIds.get(el);
  }

  function norm(s) {
    return (s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function text(el) {
    if (!el) return '';
    if (el.matches?.('sup,sub,math,mjx-container') || el.querySelector?.('sup,sub,math,mjx-container')) return norm(mathText(el));
    // innerText 会忽略 display:none 的内容，比 textContent 更贴近用户所见
    return norm(el.innerText != null ? el.innerText : el.textContent);
  }

  /** Preserve mathematical structure instead of flattening m^n into mn.
   * Read rendered MathJax/MathML, not speech labels or duplicate assistive trees.
   * The original DOM stays untouched, including its accessibility attributes.
   */
  function mathText(node) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1) return '';
    const tag = node.localName;
    if (node.matches('script,style,noscript,annotation,annotation-xml,mjx-speech,mjx-assistive-mml,.__mas_select_hint,[hidden]')) return '';
    const style = node.ownerDocument.defaultView.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return '';
    const children = () => Array.from(node.childNodes).map(mathText).join('');
    const value = part => part ? norm(mathText(part)) : '';
    const base = part => { const s = value(part); return /^[\p{L}\p{N}]$|^\d+(?:\.\d+)?$/u.test(s) ? s : '(' + s + ')'; };
    const parts = Array.from(node.children);
    if (tag === 'mjx-container') return value(node.querySelector('mjx-math, math'));
    if (tag === 'sup' || tag === 'sub') return (tag === 'sup' ? '^(' : '_(') + norm(children()) + ')';
    if (tag === 'msup' || tag === 'mjx-msup' || tag === 'msub' || tag === 'mjx-msub') {
      return base(parts[0]) + (tag.endsWith('msup') ? '^(' : '_(') + value(parts[1]) + ')';
    }
    if (tag === 'msubsup') return base(parts[0]) + '_(' + value(parts[1]) + ')^(' + value(parts[2]) + ')';
    if (tag === 'mjx-msubsup') {
      return base(parts[0]) + '_(' + value(node.querySelector('mjx-sub')) + ')^(' + value(node.querySelector('mjx-sup')) + ')';
    }
    if (tag === 'mfrac' || tag === 'mjx-mfrac') {
      const numerator = tag === 'mfrac' ? parts[0] : node.querySelector('mjx-num');
      const denominator = tag === 'mfrac' ? parts[1] : node.querySelector('mjx-den');
      return '(' + value(numerator) + ')/(' + value(denominator) + ')';
    }
    if (tag === 'msqrt' || tag === 'mjx-msqrt') return 'sqrt(' + (tag === 'msqrt' ? norm(children()) : value(node.querySelector('mjx-box'))) + ')';
    if (tag === 'mroot') return 'root(' + value(parts[0]) + ',' + value(parts[1]) + ')';
    // Some CHTML glyphs have no text node; the mjx-cHEX class names the code point.
    if (tag === 'mjx-c' && !norm(node.textContent)) {
      const hex = /(?:^|\s)mjx-c([\da-f]+)(?:\s|$)/i.exec(node.getAttribute('class') || '')?.[1];
      const code = hex && parseInt(hex, 16);
      if (code && code <= 0x10ffff) return String.fromCodePoint(code);
    }
    const content = children();
    return /^(?:p|div|li|tr|br)$/.test(tag) ? '\n' + content + '\n' : content;
  }

  function rectOf(el) {
    try {
      return el.getBoundingClientRect();
    } catch (_) {
      return { width: 0, height: 0 };
    }
  }

  function labelElementFor(input) {
    if (input.labels && input.labels.length) {
      return Array.from(input.labels).find(label => label.htmlFor === input.id) || input.labels[0];
    }
    const doc = input.ownerDocument || document;
    if (input.id) {
      const esc = window.CSS && CSS.escape ? CSS.escape(input.id) : input.id.replace(/["\\]/g, '\\$&');
      const lab = doc.querySelector('label[for="' + esc + '"]');
      if (lab) return lab;
    }
    return input.closest('label');
  }

  const CANVAS_QUESTION = '.question.multiple_choice_question, .question.multiple_answers_question, .question.true_false_question';
  const CANVAS_NUMERIC_QUESTION = '.question.numerical_question, .question.calculated_question';
  const CANVAS_MATCHING_QUESTION = '.question.matching_question';
  const VISUAL_SELECTOR = 'img, svg, canvas';
  const CONNECT_FRAME = '.worksheet__main iframe.external[title="Assessment Tool iFrame"]';
  const connectChoiceCache = new WeakMap();
  const connectRuntimeChoices = new WeakMap();
  const connectRuntimeIssues = new WeakMap();
  let connectReadTask = null;

  async function refreshConnectChoices() {
    if (connectReadTask) return connectReadTask;
    const frames = Array.from(document.querySelectorAll(CONNECT_FRAME)).filter(isVisible);
    if (!frames.length) return;
    connectReadTask = (async () => {
      const targets = frames.map(frame => {
        const doc = frame.contentDocument;
        return {frame,doc,cells:new Set(doc?.querySelectorAll('#jQuerySheet td.responseCell') || []),token:crypto.randomUUID()};
      });
      targets.forEach(({frame,token}) => frame.setAttribute('data-mas-connect-target',token));
      try {
        const response = await new Promise(resolve => {
          try {
            chrome.runtime.sendMessage({type:'MCQ_CONNECT_CHOICES',payload:{targets:targets.map(({token})=>({token}))}}, reply =>
              resolve(chrome.runtime.lastError ? null : reply));
          } catch (_) { resolve(null); }
        });
        if (!response?.ok || !Array.isArray(response.frames)) return;
        for (const {frame,doc:originalDocument,cells:originalCells,token} of targets) {
          if (!frame.isConnected || frame.getAttribute('data-mas-connect-target') !== token) continue;
          const record = response.frames.find(item => item.token === token);
          try {
            const doc = frame.contentDocument;
            if (doc !== originalDocument) continue;
            const cells = doc?.querySelectorAll('#jQuerySheet table.jSheet td.dropDownList.responseCell[dropdownid]') || [];
            for (const cell of cells) {
              connectRuntimeChoices.delete(cell);
              connectRuntimeIssues.delete(cell);
              if (!originalCells.has(cell)) continue;
              const item = record?.cells?.find(item => item.id === cell.id && item.dropdownId === cell.getAttribute('dropdownid'));
              if (item?.issue) connectRuntimeIssues.set(cell,String(item.issue));
              if (item && Array.isArray(item.options) && item.options.every(value=>typeof value==='string')) {
                connectRuntimeChoices.set(cell,item.options.map(norm).filter(Boolean).sort((a,b)=>a.localeCompare(b)));
              }
            }
          } catch (_) {}
        }
      } finally {
        targets.forEach(({frame,token}) => {if(frame.getAttribute('data-mas-connect-target')===token)frame.removeAttribute('data-mas-connect-target');});
      }
    })().finally(() => {connectReadTask=null;});
    return connectReadTask;
  }

  function isDelegatedConnectFrame() {
    try { return !!window.frameElement?.matches(CONNECT_FRAME) && !!window.parent.__MCQ_DETECTOR__ && !!document.querySelector('body.accountingtool_baseaccountingtool #jQuerySheet'); }
    catch (_) { return false; }
  }

  function connectCellText(cell) {
    const copy = cell.cloneNode(true);
    copy.querySelectorAll('.__mas_select_hint').forEach(el => el.remove());
    return norm(copy.textContent);
  }

  function connectCellReadOnly(cell) {
    // Connect sets aria-readonly=true on focus for selection-only comboboxes.
    // Their menu is still editable; td-readOnly/aria-disabled lock the answer.
    const selectionOnly = cell.matches('td.dropDownList.responseCell[dropdowntype="dropDown"][role="combobox"]');
    return cell.classList.contains('td-readOnly') || cell.getAttribute('aria-disabled') === 'true' ||
      !selectionOnly && cell.getAttribute('aria-readonly') === 'true';
  }

  function connectMenuFor(cell, visibleOnly = false) {
    return Array.from(cell.ownerDocument.querySelectorAll('.listContainer [role="listbox"]')).find(menu =>
      (menu.getAttribute('aria-labelledby') || '').split(/\s+/).includes(cell.id) && (!visibleOnly || isVisible(menu)));
  }

  function connectSentence(cell) {
    const row = cell.parentElement;
    if (!row?.matches('tr')) return null;
    const fields = Array.from(row.cells).filter(td => td.classList.contains('responseCell'));
    if (!fields.includes(cell)) return null;
    if (!cell.classList.contains('aria-element')) {
      // Some Connect mixed sentences omit aria-element on the final numeric field.
      // Require known dropdown/numeric peers and visible static connectors in this
      // exact row; never infer a sentence from arbitrary unlabeled table cells.
      const table=cell.closest('table.jSheet');
      const mixedSentence=cell.matches('.responseCell.isN') && !cell.hasAttribute('headers') &&
        fields.some(td=>td.matches('.dropDownList.aria-element[dropdowntype="dropDown"]')) &&
        fields.some(td=>td.matches('.responseCell.isN.aria-element')) &&
        fields.every(td=>td.matches('.isN,.dropDownList[dropdowntype="dropDown"]')) &&
        Array.from(row.cells).filter(td=>!fields.includes(td)).every(td=>
          !td.matches('.rowHeader,.colHeader') && !!connectHeaderText(td,table));
      if (!mixedSentence) return null;
    }
    const parts = Array.from(row.cells).map(td => fields.includes(td) ? '[Blank ' + (fields.indexOf(td)+1) + ']' : connectCellText(td));
    if (!parts.some(part => part && !/^\[Blank \d+\]$/.test(part))) return null;
    return {text:norm(parts.join(' ')),index:fields.indexOf(cell)+1};
  }

  // 仅收集题目内容区域，不读取头像、导航、隐藏原文或评分反馈。
  function visualsIn(node) {
    return node ? Array.from(node.querySelectorAll(VISUAL_SELECTOR)).filter(el =>
      visualVisible(el) && !el.closest('[aria-hidden="true"], .original_question_text, .after_answers, .answer_comments, .__mas_select_hint') &&
      (el.tagName.toLowerCase() !== 'svg' || !el.closest('svg svg'))
    ) : [];
  }

  function visualVisible(el) {
    if (isVisible(el)) return true;
    if (el.tagName.toLowerCase() !== 'img' || !el.isConnected || !el.src || el.complete) return false;
    // 无固有尺寸的懒加载图片仍属于题目，不能漏图后当成纯文字题。
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  }

  function attachVisuals(q) {
    const probe = q.container.closest('avalon-probe-renderer');
    const mcgrawPrompt = probe && q.container.closest('aa-air-item')?.querySelector('.prompt');
    const stemNode = q.connectChoicePrompt || mcgrawPrompt || (q.groupContainer || q.container.closest('fieldset') || q.container).querySelector('.question_text, .question-area');
    const nodes = new Map();
    const add = (node, label) => visualsIn(node).forEach(el => { if (!nodes.has(el)) nodes.set(el, label); });
    add(stemNode || q.container, 'Question image');
    // Connect 的图表在外层题干，作答格在同源 iframe；各小题必须携带共同图表。
    if (q.connectPrompt) visualsIn(q.connectPrompt).forEach(el => {
      if (el.closest('.worksheet__main') === q.connectPrompt &&
          !el.closest('header,footer,nav,aside,[role="navigation"],.gaspar_audio__container,#goReactSpinner,.loading,.spinner') &&
          !nodes.has(el)) nodes.set(el, 'Question image');
    });
    // McGraw Hill 将图表放在选项容器之外的左侧图片组件中。
    // 仅关联当前 probe 的专用图片区，不能扩大到整页或相邻题目。
    if (probe) probe.querySelectorAll('avalon-image-renderer').forEach(renderer => {
      if (renderer.closest('avalon-probe-renderer') === probe) add(renderer, 'Question image');
    });
    q.options.forEach(o => add(o.clickTarget, 'Option ' + o.letter + ' image'));
    q.visuals = Array.from(nodes, ([element, label]) => ({ element, label,
      source: element.currentSrc || element.src || '',
      signature: visualSignature(element)
    }));
    if (q.visuals.length) q.hash = hashOf(q.hash + '::vision-v1::' + q.visuals.map(v => v.label + v.signature).join('||'));
    return q;
  }

  function visualSignature(element) {
    // currentSrc在懒加载/srcset选源时变化，不应把同一道题误当成新题。
    if (element.tagName.toLowerCase() === 'img') return element.src + '|' + (element.getAttribute('srcset') || '');
    if (element.tagName.toLowerCase() === 'canvas') {
      try { return element.toDataURL(); } catch (_) { return element.outerHTML; }
    }
    return element.outerHTML;
  }

  function isUsableInput(input, includeReadOnly) {
    const locked = input.disabled || input.readOnly || input.getAttribute('aria-disabled') === 'true';
    if (locked) {
      const supported = includeReadOnly && (input.closest(CANVAS_QUESTION) ||
        input.closest('awd-probe .awd-probe-type-multiple_select, awd-probe .awd-probe-type-multiple_choice, awd-probe .awd-probe-type-true_false'));
      if (!supported) return false;
    }
    if (input.closest('[aria-hidden="true"]')) return false;
    if (input.closest('#__mcq_panel_host')) return false;
    const r = rectOf(input);
    if (r.width > 0 && r.height > 0) return true;
    // 很多站点把原生 radio 藏起来，只渲染 label
    const lab = labelElementFor(input);
    if (lab) {
      const lr = rectOf(lab);
      return lr.width > 0 && lr.height > 0;
    }
    return false;
  }

  /**
   * 优先点 label 而不是 input：站点常把原生 input 设成 opacity:0 / 挪到屏幕外，
   * 只渲染自定义的 label（jcf、各种 UI 库都这么干）。点 label 既能原生激活 input，
   * 又能触发站点自己挂在 label 上的处理函数。
   */
  function pickClickTarget(input) {
    const lab = labelElementFor(input);
    if (lab) {
      const lr = rectOf(lab);
      if (lr.width > 0 && lr.height > 0) return lab;
    }
    return input;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('#__mcq_panel_host')) return false;
    const r = rectOf(el);
    return r.width > 0 && r.height > 0;
  }

  /** 拿到某个 input 对应的选项文本 */
  function labelTextFor(input) {
    const lab = labelElementFor(input);
    let t = lab ? text(lab) : '';
    if (!t && visualsIn(lab).length) t = '[Image option]';
    if (!t) {
      // 向上找一个「只包含这一个表单控件」的容器，它的文字通常就是选项
      let node = input.parentElement;
      let depth = 0;
      while (node && depth < 4) {
        if (node.querySelectorAll('input, textarea, select').length > 1) break;
        const t2 = text(node);
        if (t2) {
          t = t2;
          break;
        }
        node = node.parentElement;
        depth++;
      }
    }
    if (!t) t = norm(input.getAttribute('aria-label') || input.getAttribute('title') || input.value);
    return t.slice(0, MAX_OPTION_LEN);
  }

  /** 找到「包含同类型控件 >= 2 个」的最近祖先，用来给未命名的 checkbox 分组 */
  function nearestGroupContainer(input) {
    let node = input.parentElement;
    let depth = 0;
    while (node && depth < 8 && node !== document.body) {
      if (node.querySelectorAll('input[type="' + input.type + '"]').length >= 2) return node;
      node = node.parentElement;
      depth++;
    }
    return input.parentElement;
  }

  function commonAncestor(els) {
    if (!els.length) return document.body;
    let node = els[0].nodeType === 1 ? els[0] : els[0].parentElement;
    for (let i = 1; i < els.length; i++) {
      while (node && !(node === els[i] || node.contains(els[i]))) node = node.parentElement;
      if (!node) return document.body;
    }
    return node;
  }

  const CHOICE_CONTROLS = 'input[type="radio"], input[type="checkbox"], [role="radio"], [role="option"]';

  /**
   * 往上爬的时候不能跨进「含有别的题目的选项控件」的容器，
   * 否则题干会把整页的文字都吸进来（也会让页面上的 UI 开关被误判成题目）。
   */
  function ownsOnly(node, optionEls) {
    const found = node.querySelectorAll(CHOICE_CONTROLS);
    for (const c of found) {
      // c.contains(o)：有些站点用 <label role="radio"> 反过来包着真正的 <input>，
      // 这种「控件包着我们的选项」也算自己人，不能当成别的题目
      if (!optionEls.some((o) => o === c || o.contains(c) || c.contains(o))) return false;
    }
    return true;
  }

  /** 这个节点本身像不像「另一道题的选项区」——用来防止题干兜底时吞掉上一道题 */
  function looksLikeOptionBlock(el) {
    if (el.querySelector(CHOICE_CONTROLS)) return true;
    for (const list of el.querySelectorAll('ul, ol, [class*="option"], [class*="choice"], [class*="answer"]')) {
      const kids = Array.from(list.children);
      if (kids.length >= 2 && kids.every((k) => LETTER_PREFIX.test(text(k)))) return true;
    }
    return false;
  }

  /**
   * 选项容器上的 aria-labelledby 往往直接指着题干（无障碍规范要求），
   * 比「父容器文本减选项」可靠得多，优先用它。
   */
  function ariaStem(common, optionEls) {
    const doc = common.ownerDocument || document;
    let node = common;
    for (let i = 0; i < 3 && node && node !== doc.body; i++) {
      const ref = node.getAttribute && node.getAttribute('aria-labelledby');
      if (ref) {
        const targets = ref
          .split(/\s+/)
          .map((id) => doc.getElementById(id))
          .filter(Boolean)
          // 指向的节点如果把选项也包在里面，那它不是题干而是整块区域
          .filter((el) => !optionEls.some((o) => el.contains(o)));
        const t = norm(targets.map(text).join(' '));
        if (t.length >= 8) return t.length > MAX_STEM_LEN ? t.slice(-MAX_STEM_LEN) : t;
      }
      node = node.parentElement;
    }
    return '';
  }

  /**
   * 优先读取第一组选项之前的内容。对错反馈通常插在选项后面；如果直接拿整块容器文字，
   * "Correct… / More on this topic / Next" 会混进题干，让同一道题提交前后的 hash 不同。
   */
  function precedingStem(common, optionEls) {
    const first = optionEls[0];
    if (!common || !first) return '';
    let node = common;
    for (let depth = 0; depth < 6 && node && node !== document.body; depth++) {
      let branch = first;
      while (branch && branch.parentElement !== node) branch = branch.parentElement;
      if (branch) {
        let sib = branch.previousElementSibling;
        let guard = 0;
        while (sib && guard++ < 5) {
          if (!looksLikeOptionBlock(sib)) {
            const t = text(sib);
            if (t.length >= 8) return t.length > MAX_STEM_LEN ? t.slice(-MAX_STEM_LEN) : t;
          }
          sib = sib.previousElementSibling;
        }
      }
      node = node.parentElement;
    }
    return '';
  }

  /** 从选项容器往上找题干：父容器文本减去所有选项文本 */
  function findStem(common, optionTexts, optionEls) {
    const aria = ariaStem(common, optionEls);
    if (aria) return aria;
    const before = precedingStem(common, optionEls);
    if (before) return before;

    let node = common;
    for (let i = 0; i < 7 && node && node !== document.documentElement; i++) {
      if (i > 0 && !ownsOnly(node, optionEls)) break;
      let t = text(node);
      for (const ot of optionTexts) {
        if (ot && ot.length > 1) t = t.split(ot).join(' | ');
      }
      t = norm(t.replace(/\|+/g, ' ').replace(/\s+/g, ' '));
      if (t.length >= 8) return t.length > MAX_STEM_LEN ? t.slice(-MAX_STEM_LEN) : t;
      node = node.parentElement;
    }
    // 兜底：往前找兄弟节点的文字
    let sib = common ? common.previousElementSibling : null;
    let guard = 0;
    while (sib && guard++ < 5) {
      if (!looksLikeOptionBlock(sib)) {
        const t = text(sib);
        if (t.length >= 8) return t.slice(-MAX_STEM_LEN);
      }
      sib = sib.previousElementSibling;
    }
    return '';
  }

  function hashOf(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return 'q' + h.toString(36);
  }

  function stripPrefix(s) {
    const out = s.replace(LETTER_PREFIX, '');
    return out.length >= 1 ? out : s;
  }

  // ---------- 三种候选来源 ----------

  /** 1) 原生 radio / checkbox */
  function inputGroups(root, includeReadOnly) {
    const inputs = Array.from(root.querySelectorAll('input[type="radio"], input[type="checkbox"]'))
      .filter((input) => isUsableInput(input, includeReadOnly));
    const groups = new Map();
    for (const input of inputs) {
      let key;
      if (input.type === 'radio' && input.name) {
        key = 'r|' + idFor(input.form) + '|' + input.name;
      } else {
        key = 'c|' + input.type + '|' + idFor(nearestGroupContainer(input));
      }
      if (!groups.has(key)) groups.set(key, { type: input.type === 'radio' ? 'single' : 'multi', els: [] });
      groups.get(key).els.push(input);
    }
    const out = [];
    for (const g of groups.values()) {
      if (g.els.length < 2) continue;
      out.push({
        type: g.type,
        optionEls: g.els,
        options: g.els.map((input) => ({
          input,
          clickTarget: pickClickTarget(input),
          raw: labelTextFor(input)
        }))
      });
    }
    return out;
  }

  /** 2) ARIA 自定义控件 */
  function ariaGroups(root) {
    const out = [];
    root.querySelectorAll('[role="radiogroup"], [role="listbox"]').forEach((g) => {
      if (g.closest('body.accountingtool_baseaccountingtool .listContainer')) return; // Connect 的共享菜单不是一道独立题。
      const opts = Array.from(g.querySelectorAll('[role="radio"], [role="option"]')).filter(isVisible);
      if (opts.length < 2) return;
      if (opts.some((o) => o.querySelector('input[type="radio"], input[type="checkbox"]'))) return; // 交给 inputGroups
      out.push({
        type: g.getAttribute('aria-multiselectable') === 'true' ? 'multi' : 'single',
        optionEls: opts,
        options: opts.map((el) => ({ input: null, clickTarget: el, raw: text(el).slice(0, MAX_OPTION_LEN) }))
      });
    });
    return out;
  }

  /** 3) 纯 div/li 列表，靠 "A." "B)" 这样的前缀识别 */
  function letteredGroups(root) {
    const out = [];
    const containers = root.querySelectorAll(
      'ul, ol, [class*="option"], [class*="Option"], [class*="choice"], [class*="Choice"], [class*="answer"], [class*="Answer"]'
    );
    const seen = new Set();
    containers.forEach((c) => {
      if (!isVisible(c) || seen.has(c)) return;
      if (c.closest(CANVAS_NUMERIC_QUESTION + ', ' + CANVAS_MATCHING_QUESTION)) return;
      // Connect 的 a./b./d. 列表列的是小问，实际作答控件由同源 iframe 适配器读取。
      if (c.querySelector(CONNECT_FRAME)) return;
      if (c.querySelector('input[type="radio"], input[type="checkbox"], [role="radio"], [role="option"]')) return;
      const kids = Array.from(c.children).filter(isVisible);
      if (kids.length < 2 || kids.length > 12) return;
      const letters = [];
      for (const k of kids) {
        const m = text(k).match(LETTER_PREFIX);
        if (!m) return;
        letters.push(m[1].toUpperCase());
      }
      if (new Set(letters).size !== letters.length) return;
      kids.forEach((k) => seen.add(k));
      seen.add(c);
      out.push({
        type: 'single',
        optionEls: kids,
        options: kids.map((el) => ({ input: null, clickTarget: el, raw: text(el).slice(0, MAX_OPTION_LEN) }))
      });
    });
    return out;
  }

  // ---------- 汇总 ----------

  /** AIR matching tiles can move or be recreated; keys, not DOM order, identify choices. */
  function mcgrawMatchingQuestions(root, includeReadOnly) {
    const visible = node => isVisible(node) && !node.closest('[hidden],[aria-hidden="true"]') && node.ownerDocument.defaultView.getComputedStyle(node).visibility !== 'hidden';
    return Array.from(root.querySelectorAll('awd-probe .awd-probe-type-matching .matching-component')).flatMap(group => {
      if (!visible(group)) return [];
      const instruction = text(group.querySelector(':scope > .prompt'));
      const rows = Array.from(group.querySelectorAll(':scope > .responses-container > .match-row'));
      const labels = rows.map(row => text(row.querySelector('.match-prompt-label')));
      const tiles = Array.from(group.querySelectorAll('.draggableItem[data-item-key]')).filter(tile => tile.closest('.matching-component') === group);
      const candidates = tiles.map(tile => ({key: tile.getAttribute('data-item-key'), text: text(tile.querySelector('.dragItemContent')), tile}))
        .sort((a, b) => a.key.localeCompare(b.key));
      const readOnly = !!group.closest('.awd-probe-mode-studentReview') || !group.classList.contains('-testing') || group.getAttribute('aria-disabled') === 'true';
      if (readOnly && !includeReadOnly) return [];
      const issues = [];
      if (!instruction || !rows.length || labels.some(label => !label) || rows.some(row => !visible(row))) issues.push('配对题题干或行标签不完整');
      if (candidates.length !== group.querySelectorAll('.draggableItem').length || candidates.length < 2 || candidates.length > LETTERS.length || candidates.some(c => !c.key || !c.text || !visible(c.tile)) ||
          new Set(candidates.map(c => c.key)).size !== candidates.length || new Set(candidates.map(c => c.text)).size !== candidates.length) issues.push('拖拽候选缺失或无法唯一映射');
      if (rows.some(row => !row.querySelector('.match-single-response-wrapper') || row.querySelectorAll('.droppableContainer[data-drop-target-for-element]').length !== 1 ||
          !visible(row.querySelector('.droppableContainer[data-drop-target-for-element]')))) issues.push('配对目标区域不完整');
      const signature = JSON.stringify([instruction, labels, candidates.map(c => [c.key, c.text])]);
      return rows.filter(visible).map(row => {
        const index = rows.indexOf(row);
        return {
          hash: hashOf(signature + '::mcgraw-matching::' + index),
          stem: instruction + '\nMatching rows: ' + labels.join(' | ') + '\nMatch ONLY row ' + (index + 1) + ': ' + labels[index],
          type: 'single', kind: 'matching', matchingRow: index + 1, matchingTotal: rows.length,
          container: row, groupContainer: group, answerDropZone: row.querySelector('.droppableContainer[data-drop-target-for-element]'),
          options: candidates.map((c, i) => ({letter: LETTERS[i], text: c.text, raw: c.text, dragKey: c.key, input: null, clickTarget: c.tile})),
          readOnly, incomplete: issues.length > 0, issues: issues.slice()
        };
      });
    });
  }

  /** Canvas 行标签可能只有 a/b/c；完整情境在题干中，必须连同题干一起发出。 */
  function canvasMatchingQuestions(root, includeReadOnly) {
    const containers = Array.from(root.querySelectorAll(CANVAS_MATCHING_QUESTION));
    if (root.matches?.(CANVAS_MATCHING_QUESTION)) containers.unshift(root);
    return containers.flatMap(container => {
      const stemNode = container.querySelector('.question_text');
      if (!isVisible(container) || !isVisible(stemNode)) return [];
      const instruction = text(stemNode); // 不截断末尾的匹配描述
      return Array.from(container.querySelectorAll('.answers select')).filter(isVisible).flatMap((select, index) => {
        const readOnly = select.disabled || select.getAttribute('aria-disabled') === 'true';
        if (readOnly && !includeReadOnly) return [];
        const description = text(labelElementFor(select));
        const options = Array.from(select.options).filter(o => o.value !== '' && !o.disabled && !o.hidden && !o.parentElement.disabled &&
          !/^\[?\s*(?:choose|select)\s*\]?$/i.test(norm(o.textContent))).map((o, i) => ({
            letter: LETTERS[i] || String(i + 1), text: norm(o.textContent), raw: norm(o.textContent),
            input: null, clickTarget: select, selectOption: o, value: o.value
          }));
        const issues = [];
        if (!description || !instruction) issues.push('匹配题缺少题干或行标签');
        if (select.multiple || options.length < 2 || options.some(o => !o.text) || new Set(options.map(o => o.value)).size !== options.length) issues.push('匹配选项不完整或无法唯一映射');
        const stem = instruction + '\nMatch ONLY this row: ' + (description || '[missing label]');
        return [{ hash: hashOf(stem + '::canvas-matching::' + index + '::' + options.map(o => o.text).join('||')),
          stem, type: 'single', kind: 'matching', matchingRow: index + 1, container, groupContainer: container,
          answerSelect: select, options, readOnly, incomplete: issues.length > 0, issues }];
      });
    });
  }

  /** Sage 配对/排序题：按行求解，保留排序位置和各行真实选项值。 */
  function sageMatchingQuestions(root, includeReadOnly) {
    const questions = [];
    root.querySelectorAll('.question-area[id^="matchingType"], .question-area[id^="orderingType"]').forEach(stemNode => {
      const fieldset = stemNode.closest('fieldset');
      if (!fieldset || !isVisible(stemNode)) return;
      const instruction = text(stemNode);
      const ordering = stemNode.id.startsWith('orderingType');
      const selects = Array.from(fieldset.querySelectorAll('.answer-area select'));
      const positions = selects.map(select => text(select.closest('.numbered-item')?.querySelector('.label')));
      selects.forEach((select, index) => {
        if (!isVisible(select) || select.closest('[aria-hidden="true"]')) return;
        const readOnly = select.disabled || select.getAttribute('aria-disabled') === 'true';
        if (readOnly && !includeReadOnly) return;
        const label = labelElementFor(select);
        const description = ordering ? positions[index] : text(label);
        const options = Array.from(select.options).filter(option => {
          const value = option.value;
          const labelText = norm(option.textContent);
          return !option.disabled && !option.hidden && !option.parentElement.disabled && value !== '' &&
            !/^(?:select|choose)(?: an?| your)? (?:option|answer|category)[.!…]*$|^please select|^请选择/i.test(labelText);
        }).map((option, i) => ({
          letter: LETTERS[i] || String(i + 1),
          text: norm(option.getAttribute('data-answertext') || option.textContent).slice(0, MAX_OPTION_LEN),
          raw: norm(option.textContent), input: null, clickTarget: select,
          selectOption: option, value: option.value
        }));
        const stem = ordering
          ? instruction.slice(0, MAX_STEM_LEN - 200) + '\nOrdering question: use each item exactly once across all ' + selects.length + ' positions.\nSelect ONLY position ' + (index + 1) + ' of ' + selects.length + ' in the requested order.'
          : (instruction + '\nDescription: ' + (description || '[配对描述缺失]')).slice(0, MAX_STEM_LEN);
        const issues = [];
        if (ordering) {
          if (positions.some((position, i) => position !== String(i + 1))) issues.push('排序位置缺失或顺序不明确');
          if (options.length !== selects.length) issues.push('排序候选数量与位置数量不一致');
          if (new Set(options.map(option => option.text)).size !== options.length) issues.push('排序候选文字重复，无法确定顺序');
        } else if (!description) issues.push('下拉框缺少对应的配对描述');
        if (!instruction) issues.push('下拉题缺少题干');
        if (select.multiple) issues.push('配对项为多选下拉框，暂不自动作答');
        if (options.length < 2 || options.some(option => !option.text)) issues.push('配对选项文字不足');
        if (new Set(options.map(option => option.value)).size !== options.length) issues.push('下拉选项值重复，无法确定目标');
        questions.push({
          hash: hashOf(stem + (ordering ? '::ordering::' : '::matching::') + options.map(option => option.text).join('||')),
          stem, type: 'single', kind: ordering ? 'ordering' : 'matching', matchingRow: index + 1,
          ...(ordering ? { orderingTotal: selects.length } : {}),
          container: select.closest('.choice') || select.parentElement,
          answerSelect: select, groupContainer: fieldset, options,
          readOnly, incomplete: issues.length > 0, issues
        });
      });
    });
    return questions;
  }

  function connectHeaderText(node, table) {
    if (!node || node.closest('table') !== table || !node.matches('.td-readOnly,th') || !isVisible(node) ||
      node.closest('[hidden],[aria-hidden="true"]') || node.matches('.responseCell') || node.querySelector('input,textarea,select,.responseCell')) return '';
    for (let current=node;current && table.contains(current);current=current.parentElement) {
      const style=node.ownerDocument.defaultView.getComputedStyle(current);
      if (style.display==='none' || style.visibility!=='visible' || Number(style.opacity)===0) return '';
    }
    const copy=node.cloneNode(true);
    const originals=Array.from(node.querySelectorAll('*')), copies=Array.from(copy.querySelectorAll('*'));
    originals.forEach((element,index)=>{
      const style=node.ownerDocument.defaultView.getComputedStyle(element);
      if (style.display==='none' || style.visibility!=='visible' || Number(style.opacity)===0) copies[index].remove();
    });
    copy.querySelectorAll('script,style,[hidden],[aria-hidden="true"],.__mas_select_hint').forEach(el=>el.remove());
    copy.querySelectorAll('br').forEach(el=>el.replaceWith(node.ownerDocument.createTextNode(' ')));
    return norm(copy.textContent);
  }

  // Use logical HTML columns, including colspan/rowspan. Decorative percent/currency
  // columns must not shift the response cell onto the neighbouring heading.
  function connectTablePositions(table) {
    const rows=Array.from(table.rows), grid=[], positions=new Map();
    for (let row=0;row<rows.length;row++) {
      grid[row] ||= [];
      let col=0;
      for (const cell of rows[row].cells) {
        if (cell.closest('table')!==table) continue;
        while (grid[row][col]) col++;
        const width=cell.colSpan, groupRows=Array.from(rows[row].parentElement.children).filter(el=>el.matches('tr'));
        const height=Math.min(cell.rowSpan || groupRows.length-groupRows.indexOf(rows[row]),rows.length-row);
        for (let y=row;y<row+height;y++) {
          grid[y] ||= [];
          for (let x=col;x<col+width;x++) {
            if (grid[y][x]) return null; // Invalid overlapping spans cannot identify a unique column.
            grid[y][x]=cell;
          }
        }
        positions.set(cell,{row,col,width,height});col+=width;
      }
    }
    return positions;
  }

  function connectColumnLabel(cell, table, headerIds, columnHeaders, positions) {
    if (!columnHeaders.length || Array.from(cell.parentElement.cells).filter(td=>td.matches('.responseCell') && isVisible(td)).length<2) return null;
    const position=positions?.get(cell), doc=cell.ownerDocument;
    const refs=headerIds.map(id=>doc.getElementById(id));
    const rows=position ? Array.from(table.querySelectorAll('.rowHeader,th[scope="row"]')).filter(node=>{
      const p=positions.get(node);
      return p && p.row<=position.row && p.row+p.height>position.row && p.col+p.width<=position.col && connectHeaderText(node,table);
    }) : [];
    const columns=position ? columnHeaders.filter(node=>{
      const p=positions.get(node);
      return p && p.row+p.height<=position.row && p.col<=position.col && p.col+p.width>=position.col+position.width && connectHeaderText(node,table);
    }) : [];
    const issues=[];
    if (rows.length!==1 || columns.length!==1) issues.push('无法根据可见表头唯一确定该单元格对应的行和列');
    if (columns.length===1 && Array.from(cell.parentElement.cells).some(peer=>{
      if (peer===cell || !peer.matches('.responseCell') || !isVisible(peer)) return false;
      const p=positions.get(peer);
      return columnHeaders.some(header=>{
        const h=positions.get(header);
        return p && h && h.row+h.height<=p.row && h.col<=p.col && h.col+h.width>=p.col+p.width &&
          connectHeaderText(header,table)===connectHeaderText(columns[0],table);
      });
    })) issues.push('同一行多个作答格的列标题重复或共用，无法唯一确定目标');
    if (refs.some(node=>!node || node.closest('table')!==table)) issues.push('显式表头引用缺失或不属于当前表格');
    // The supplied save points Private to an existing but empty spacer header.
    // Recover that blank from the actual column; never silently replace a conflicting nonempty header.
    if (refs.some(node=>node && node!==rows[0] && node!==columns[0] && connectHeaderText(node,table))) issues.push('显式表头关联与可见行列标题不一致');
    return {description:[rows.length===1?connectHeaderText(rows[0],table):'[行标签缺失]',columns.length===1?connectHeaderText(columns[0],table):'[列标签缺失]'].join(' '),issues};
  }

  /** Connect Accounting Tool：逐作答单元格识别，共用浮动候选菜单。 */
  function connectMatchingQuestions(root, includeReadOnly, instruction) {
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    const tables = root.querySelectorAll('body.accountingtool_baseaccountingtool #jQuerySheet table.jSheet');
    return Array.from(tables).flatMap(table => {
      const columnHeaders=Array.from(table.querySelectorAll('.colHeader,th[scope="col"]')).filter(node=>node.closest('table')===table);
      const positions=columnHeaders.length?connectTablePositions(table):null;
      let choices = connectChoiceCache.get(table);
      if (!choices) connectChoiceCache.set(table, choices = new Map());
      // 共用菜单即使关闭也保留实际候选，只按同一表内的 dropdownid 复用。
      doc.querySelectorAll('.listContainer [role="listbox"][aria-labelledby]').forEach(menu => {
        const owner = doc.getElementById((menu.getAttribute('aria-labelledby') || '').trim());
        if (!owner || owner.closest('table.jSheet') !== table) return;
        const labels = Array.from(menu.querySelectorAll('[role="option"]')).map(item => norm(item.querySelector('.list_content')?.textContent || '')).filter(Boolean).sort((a,b)=>a.localeCompare(b));
        if (labels.length) choices.set(owner.getAttribute('dropdownid'), labels);
      });
      return Array.from(table.querySelectorAll('td.responseCell')).filter(isVisible).flatMap((cell, index) => {
        const readOnly = connectCellReadOnly(cell);
        if (readOnly && !includeReadOnly) return [];
        const headerIds = (cell.getAttribute('headers') || '').trim().split(/\s+/).filter(Boolean);
        const headers = headerIds.map(id => doc.getElementById(id)).filter(node => node && table.contains(node));
        const columnLabel=connectColumnLabel(cell,table,headerIds,columnHeaders,positions);
        let description = columnLabel?.description ?? headers.map(text).join(' ');
        // 部分 Connect 双列表格没有 headers；只接受同一行、唯一空位左侧的静态行标题。
        if (!columnLabel && !cell.hasAttribute('headers')) {
          const row = cell.parentElement, label = row?.cells?.[0];
          if (row?.cells?.length === 2 && row.cells[1] === cell && label.matches('.rowHeader.td-readOnly') &&
              isVisible(label) && !label.closest('[hidden],[aria-hidden="true"]') &&
              doc.defaultView.getComputedStyle(label).visibility === 'visible' &&
              !label.querySelector('input,textarea,select,.responseCell')) description = connectCellText(label);
        }
        const sentence = !description ? connectSentence(cell) : null;
        const dropdown = cell.classList.contains('dropDownList');
        // Plain response cells use the same jSheet editor without numeric-only
        // validation. Keep them on the text protocol rather than guessing a number.
        const plainText = !dropdown && !cell.classList.contains('isN') && cell.matches('.response.col-row-element') &&
          !cell.hasAttribute('dropdowntype') && !cell.hasAttribute('dropdownid') &&
          !cell.querySelector('input,textarea,select,button,[contenteditable]');
        const labels = connectRuntimeChoices.get(cell) || choices.get(cell.getAttribute('dropdownid')) || [];
        const issues = columnLabel?.issues.slice() || [];
        if (!instruction || (!description && !sentence)) issues.push('缺少共同题干或该行标签');
        if (dropdown) {
          if (cell.getAttribute('dropdowntype') !== 'dropDown') issues.push('暂不支持该类型的表格下拉框');
          if (connectRuntimeIssues.has(cell)) issues.push(connectRuntimeIssues.get(cell));
          if (labels.length < 2) issues.push('候选数据尚未就绪，请稍后重新扫描');
          if (new Set(labels).size !== labels.length) issues.push('候选文字重复，无法唯一选择');
        } else if (!cell.classList.contains('isN') && !plainText) issues.push('暂不支持该类型的表格填写单元格');
        let stem = (instruction || '[共同题干缺失]') + (sentence
          ? '\nComplete this sentence: ' + sentence.text + '\nAnswer ONLY [Blank ' + sentence.index + '].'
          : '\nMatch ONLY this row: ' + (description || '[行标签缺失]'));
        if (!dropdown && connectCellText(cell.nextElementSibling || cell).startsWith('%')) stem += '\nThe percent sign is already printed after the blank. Return the percentage number without a percent sign.';
        return [{
          hash: hashOf(stem + (dropdown ? '::connect-matching-v1::' + cell.getAttribute('dropdownid') + '::' + labels.join('||') : plainText ? '::connect-text-v1' : '::connect-numeric-v1')),
          stem, type:dropdown?'single':plainText?'text':'numeric', kind:dropdown?'matching':plainText?'connect-text':'connect-numeric', matchingRow:index+1, container:cell, groupContainer:table,
          ...(dropdown?{answerCell:cell}:plainText?{answerTextCell:cell,answerInputs:[cell],blanks:[{index:1,label:description||'Blank '+sentence?.index,maxLength:null}]}:{answerNumberCell:cell,answerInput:null}), readOnly, incomplete:issues.length>0, issues,
          options:dropdown?labels.map((label,i) => ({letter:LETTERS[i] || String(i+1),text:label,raw:label,value:label,input:null,clickTarget:cell,connectCell:cell})):[]
        }];
      });
    });
  }

  function connectContextText(node) {
    const copy = node.cloneNode(true);
    const originals = [node, ...node.querySelectorAll('*')], clones = [copy, ...copy.querySelectorAll('*')];
    originals.forEach((original, index) => {
      const style = original.ownerDocument.defaultView.getComputedStyle(original);
      if (original.matches('script,style,noscript,iframe,.gaspar_audio__container,.t-hidden,[hidden],[aria-hidden="true"],.__mas_select_hint') ||
          style.display === 'none' || style.visibility === 'hidden') {
        if (index === 0) copy.textContent = '';
        else clones[index].remove();
      }
    });
    copy.querySelectorAll('p,div,br,li,h1,h2,h3,h4,table,tr,th,td').forEach(element => {element.before(' '); element.after(' ');});
    return norm(copy.textContent);
  }

  function connectFrameQuestions(root, includeReadOnly) {
    const contexts = new Map();
    const questions = Array.from(root.querySelectorAll(CONNECT_FRAME)).flatMap(frame => {
      try {
        const doc = frame.contentDocument;
        if (!doc || !isVisible(frame) || frame.closest('[hidden],[aria-hidden="true"]') || frame.ownerDocument.defaultView.getComputedStyle(frame).visibility === 'hidden') return [];
        const prompt = frame.closest('.worksheet__main');
        if (!contexts.has(prompt)) contexts.set(prompt, connectContextText(prompt));
        const section = frame.closest('li');
        // Only an explicit section owning this one answer table establishes a target.
        // Do not infer the requested result from iframe order or repeated row labels.
        const ownsSection = section && prompt.contains(section) && section.querySelectorAll(CONNECT_FRAME).length === 1;
        const blocks = ownsSection ? Array.from(section.querySelectorAll('p,h1,h2,h3,h4')) : [];
        const heading = ownsSection ? (blocks.length ? blocks.map(connectContextText).find(Boolean) || '' : connectContextText(section)) : '';
        const missingSection = ownsSection && (!heading || /^note\s*:/i.test(heading));
        const local = ownsSection && !missingSection ? connectContextText(section) : '';
        const instruction = contexts.get(prompt) + (local ? '\nTarget subquestion: ' + local + '\nAnswer only this target subquestion and the requested row below.' +
          '\nThe target subquestion defines the requested event or operation. Use the row label to locate a field within that target; do not substitute a different event based on a generic table label.' : '');
        return connectMatchingQuestions(doc, includeReadOnly, instruction).map(q => ({...q, connectPrompt:prompt, connectSubquestion:local,
          incomplete:q.incomplete || !!missingSection, issues:missingSection ? [...q.issues,'该作答表格对应的小问题干缺失或隐藏'] : q.issues}));
      } catch (_) { return []; }
    });
    const targets = new Map();
    for (const q of questions) {
      let groups = targets.get(q.connectPrompt);
      if (!groups) targets.set(q.connectPrompt, groups = new Map());
      const peers = groups.get(q.hash) || [];
      peers.push(q); groups.set(q.hash, peers);
    }
    for (const groups of targets.values()) for (const peers of groups.values()) if (peers.length > 1) {
      peers.forEach(q => {q.incomplete = true; q.issues.push('多个作答项共享相同描述，缺少唯一的小问关联，请检查小问题干');});
    }
    return questions;
  }

  /** Canvas 数字题只有一个文本/数字输入框，结果页中的答案列表是反馈，不是选项。 */
  function canvasNumericQuestions(root, includeReadOnly) {
    const questions = [];
    const containers = Array.from(root.querySelectorAll(CANVAS_NUMERIC_QUESTION));
    if (root.matches && root.matches(CANVAS_NUMERIC_QUESTION)) containers.unshift(root);
    containers.forEach((container) => {
      if (!isVisible(container)) return;
      const stemNode = container.querySelector('.question_text');
      if (!stemNode || !isVisible(stemNode)) return;
      const stem = text(stemNode).slice(0, MAX_STEM_LEN);
      if (stem.length < 8 && !visualsIn(stemNode).length) return;
      const inputs = Array.from(container.querySelectorAll('input[type="text"], input[type="number"], input:not([type])'))
        .filter((input) => isVisible(input) && !input.closest('[aria-hidden="true"]'));
      if (!inputs.length) return;
      const readOnly = inputs.some((input) => input.disabled || input.readOnly || input.getAttribute('aria-disabled') === 'true');
      if (readOnly && !includeReadOnly) return;
      const heading = container.querySelector('.header .name, .question_name');
      const number = heading && text(heading).match(/question\s+(\d+)/i);
      questions.push({
        hash: hashOf(stem + '::numeric'), stem, type: 'numeric', container,
        answerInput: inputs.length === 1 ? inputs[0] : null,
        questionNumber: number ? number[1] : null,
        readOnly, incomplete: inputs.length !== 1,
        issues: inputs.length === 1 ? [] : ['发现多个数字输入框，尚无法确定各空的对应关系'],
        options: []
      });
    });
    return questions;
  }

  /** McGraw Hill 将文本空位直接嵌在 .prompt 中；空位位置必须进入题干。 */
  function mcgrawTextQuestions(root, includeReadOnly) {
    return Array.from(root.querySelectorAll('awd-probe .awd-probe-type-fill_in_the_blank .fitb-fieldset')).flatMap(container => {
      const prompt = container.querySelector('.prompt');
      if (!isVisible(container) || !isVisible(prompt)) return [];
      const allInputs = Array.from(prompt.querySelectorAll('input.fitb-input'));
      const answerInputs = allInputs.filter(input => isVisible(input) && !input.closest('[aria-hidden="true"]'));
      if (!answerInputs.length) return [];
      const readOnly = answerInputs.some(input => input.disabled || input.readOnly || input.getAttribute('aria-disabled') === 'true');
      if (readOnly && !includeReadOnly) return [];
      const copy = prompt.cloneNode(true);
      const clonedInputs = Array.from(copy.querySelectorAll('input.fitb-input'));
      clonedInputs.forEach((input, index) => {
        const blank = answerInputs.indexOf(allInputs[index]);
        input.replaceWith(blank >= 0 ? ' [Blank ' + (blank + 1) + '] ' : '');
      });
      copy.querySelectorAll('._visuallyHidden, [hidden], [aria-hidden="true"], [role="status"], .__mas_select_hint').forEach(el => el.remove());
      const stem = norm(copy.textContent);
      const blanks = answerInputs.map((input, index) => ({
        index: index + 1, label: norm(input.getAttribute('aria-label')) || 'Blank ' + (index + 1),
        maxLength: input.maxLength >= 0 ? input.maxLength : null
      }));
      const issues = [];
      if (answerInputs.some(input => input.type !== 'text')) issues.push('填空含非文本输入框，暂不自动填写');
      if (answerInputs.length > 30) issues.push('填空数量超过30，暂不自动填写');
      if (!stem.replace(/\[Blank \d+\]/g, '').trim()) issues.push('填空题缺少题干');
      return [{
        hash: hashOf(stem + '::text-v1::' + JSON.stringify(blanks)), stem, type: 'text',
        container, answerInputs, blanks, options: [], readOnly,
        incomplete: issues.length > 0, issues
      }];
    });
  }

  /** Connect 原生选择题的题干/数据表是 answers-wrap 的兄弟，legend 只是题型标题。 */
  function connectChoiceContent(common, options) {
    const answers = common.closest('.answers-wrap.multiple-choice, .answers-wrap.check-all-that-apply, .answers-wrap.boolean');
    if (!answers?.closest('main.l-main')) return null;
    let prompt = answers.previousElementSibling;
    while (prompt && !prompt.matches('.question-wrap')) {
      // 不跨过另一组选项去借用上一题的题干。
      if (prompt.matches('.answers-wrap')) { prompt = null; break; }
      prompt = prompt.previousElementSibling;
    }
    let stem = '';
    if (prompt && isVisible(prompt)) {
      const copy = prompt.cloneNode(true);
      const originals = [prompt, ...prompt.querySelectorAll('*')];
      const clones = [copy, ...copy.querySelectorAll('*')];
      originals.forEach((node, index) => {
        const style = node.ownerDocument.defaultView.getComputedStyle(node);
        if (node.matches('script,style,noscript,input,textarea,select,[hidden],[aria-hidden="true"],.t-hidden,._visuallyHidden,.gaspar_audio__container,.__mas_select_hint') ||
            style.display === 'none' || style.visibility === 'hidden') {
          if (index === 0) copy.textContent = '';
          else clones[index].remove();
        }
      });
      // 即使原页面没有标签间空白，也保留表格的行列边界，避免名称和金额粘连。
      copy.querySelectorAll('p,div,br,table,thead,tbody,tr,th,td,li').forEach(node => {
        node.before(' '); node.after(' ');
      });
      stem = norm(copy.textContent);
    }
    const issues = !stem || /^(?:multiple choice|check all that apply|true or false|required\s*:?)[.!\s]*$/i.test(stem)
      ? ['Connect 选择题缺少对应的完整题干，请等待页面加载后重新扫描'] : [];
    const cata = answers.matches('.check-all-that-apply') && !!options;
    if (cata) {
      const inputs = Array.from(answers.querySelectorAll('input[type="checkbox"]'));
      const rows = options.map(option => option.input?.closest('li.answer-wrap--cata'));
      const complete = inputs.length === options.length && new Set(rows).size === options.length && options.every((option, index) => {
        const row = rows[index], input = option.input, state = row?.querySelector(':scope > .answer__span--cata');
        const label = input && labelElementFor(input);
        return input?.matches('input.answer--cata') && row?.closest('.answers-wrap') === answers &&
          row.querySelectorAll('input').length === 1 && state?.contains(input) &&
          label?.closest('li.answer-wrap--cata') === row && [row,state,label].every(node =>
            isVisible(node) && !node.closest('[hidden],[aria-hidden="true"]') &&
            node.ownerDocument.defaultView.getComputedStyle(node).visibility !== 'hidden');
      });
      if (!complete) issues.push('Connect 多选题的选项行、状态或作答控件缺失、隐藏或无法唯一对应');
      // The Ember action belongs to the li. Clicking its label also activates the
      // input, bubbling a second click to the same action and undoing the save.
      options.forEach((option, index) => { if (rows[index]) option.clickTarget = rows[index]; });
    }
    return {stem, container: answers, connectChoicePrompt: prompt, incomplete:issues.length > 0, issues,
      ...(cata ? {kind:'connect-cata'} : {})};
  }

  /** Connect True/False uses Ember buttons, without radio inputs or ARIA roles. */
  function connectBooleanQuestions(root, includeReadOnly) {
    return Array.from(root.querySelectorAll('main.l-main .answers-wrap.boolean')).flatMap(container => {
      if (!isVisible(container) || container.closest('[hidden],[aria-hidden="true"]') ||
          container.ownerDocument.defaultView.getComputedStyle(container).visibility === 'hidden') return [];
      const buttons = Array.from(container.querySelectorAll('button.answer--boolean'));
      const options = buttons.filter(button => isVisible(button) && !button.closest('[hidden],[aria-hidden="true"]') &&
        button.ownerDocument.defaultView.getComputedStyle(button).visibility !== 'hidden').map((button, index) => {
        const copy = button.cloneNode(true);
        copy.querySelectorAll('.t-hidden,[hidden],[aria-hidden="true"],.__mas_select_hint').forEach(node => node.remove());
        const label = text(copy);
        return {letter:LETTERS[index], text:label, raw:label, input:null, clickTarget:button};
      });
      const readOnly = buttons.some(button => button.disabled || button.getAttribute('aria-disabled') === 'true');
      if (readOnly && !includeReadOnly) return [];
      const content = connectChoiceContent(container);
      const issues = [...content.issues];
      if (buttons.length !== 2 || options.length !== 2 ||
          new Set(options.map(option => option.text.toLowerCase())).size !== 2 ||
          options.some(option => !/^(true|false)$/i.test(option.text))) {
        issues.push('Connect 判断题的 True/False 按钮缺失、隐藏或无法唯一识别');
      }
      return [{...content, hash:hashOf(content.stem + '::connect-boolean::' + options.map(option => option.text).join('||')),
        type:'single', kind:'connect-boolean', readOnly, incomplete:issues.length > 0, issues, options}];
    });
  }

  /** Canvas Classic 把题干放在独立 .question_text 中，不能从包含分数/反馈的整块区域取文字。 */
  function canvasContent(common, options) {
    const question = common.closest(CANVAS_QUESTION);
    const stemNode = question && question.querySelector('.question_text');
    if (!stemNode || !isVisible(stemNode)) return null;
    const fullStem = text(stemNode);
    let stem = fullStem;
    const issues = [];
    // Canvas 会把老师留下的空答案显示为占位文字。保留其 DOM 顺序供扫描，
    // 但不能把这些文字当成真实的答案送给模型，也不能靠位置猜它对应哪段题干。
    options.forEach((o) => {
      const label = o.input && labelElementFor(o.input);
      o.unavailable = /^no answer text provided[.!]*$/i.test(o.text) || !!(label && !text(label) && !visualsIn(label).length);
    });
    const usable = options.filter((o) => !o.unavailable);
    let incomplete = usable.length < 2;
    if (incomplete) issues.push('网页未提供足够的选项文字，无法确定题干选项对应哪个按钮');
    // label 可为大小写单字母；空白按钮可能在任意位置，映射按原始 label 而非位置进行。
    if (usable.length >= 2 && usable.every((o) => /^[A-Z]$/i.test(o.text))) {
      const lines = stemNode.innerText || stemNode.textContent || '';
      const matches = Array.from(lines.matchAll(/(?:^|\n)\s*([A-Z])[.．)）:：]\s+([\s\S]*?)(?=(?:\n\s*[A-Z][.．)）:：]\s+)|$)/gi));
      const byLetter = new Map(matches.map((m) => [m[1].toUpperCase(), norm(m[2])]));
      if (matches.length === usable.length && byLetter.size === usable.length && usable.every((o) => byLetter.get(o.text.toUpperCase()))) {
        stem = norm(lines.slice(0, matches[0].index));
        usable.forEach((o) => { o.text = byLetter.get(o.text.toUpperCase()).slice(0, MAX_OPTION_LEN); });
      } else {
        incomplete = true;
        issues.push('字母选项与题干中的完整文字无法一一对应');
      }
    }
    return { stem: stem.slice(0, MAX_STEM_LEN), container: question, incomplete, issues };
  }

  function collect(root, opts) {
    root = root || document;
    // 同源 Connect 由外层统一读取和作答，避免 iframe 的第二套求解器重复执行。
    if (root === document && isDelegatedConnectFrame()) return [];
    const raw = [].concat(inputGroups(root, !!(opts && opts.includeReadOnly)), ariaGroups(root), letteredGroups(root));
    const questions = [].concat(connectBooleanQuestions(root, !!opts?.includeReadOnly), connectFrameQuestions(root, !!opts?.includeReadOnly), mcgrawMatchingQuestions(root, !!opts?.includeReadOnly), mcgrawTextQuestions(root, !!(opts && opts.includeReadOnly)), canvasNumericQuestions(root, !!(opts && opts.includeReadOnly)), canvasMatchingQuestions(root, !!(opts && opts.includeReadOnly)), sageMatchingQuestions(root, !!(opts && opts.includeReadOnly)));
    const usedContainers = new Set();

    for (const g of raw) {
      const options = g.options
        .map((o, i) => ({
          letter: LETTERS[i] || String(i + 1),
          text: stripPrefix(o.raw || ''),
          raw: o.raw || '', // 保留原始文本，题干抽取要靠它做减法
          input: o.input,
          clickTarget: o.clickTarget
        }))
        .filter((o) => o.clickTarget && o.clickTarget.isConnected);

      if (options.length < 2) continue;
      if (options.every((o) => !o.text)) continue;

      const common = commonAncestor(g.optionEls);
      const cid = idFor(common);
      if (usedContainers.has(cid)) continue;

      const content = canvasContent(common, options) || connectChoiceContent(common, options);
      const stem = content ? content.stem : findStem(
        common,
        options.map((o) => o.raw || o.text),
        g.optionEls
      );
      // 过滤掉页面上那些「只是长得像选择题」的 UI 开关
      if (!content?.incomplete && stem.length < 8 && options.length < 3 && !visualsIn(content ? content.container.querySelector('.question_text') : common).length) continue;

      usedContainers.add(cid);
      questions.push({
        hash: hashOf(stem + '::' + options.map((o) => o.text).join('||')),
        stem,
        type: g.type,
        container: content ? content.container : common,
        ...(content && 'connectChoicePrompt' in content ? {connectChoicePrompt:content.connectChoicePrompt} : {}),
        ...(content?.kind ? {kind:content.kind} : {}),
        readOnly: options.some((o) => o.input && (o.input.disabled || o.input.readOnly || o.input.getAttribute('aria-disabled') === 'true')),
        incomplete: !!content?.incomplete,
        issues: content ? content.issues : [],
        options
      });
    }

    // iframe 中的节点属于不同 document，直接 compareDocumentPosition 会返回
    // DISCONNECTED 和实现相关的顺序。先比较外层 iframe，再比较内部控件。
    const paths=new Map(questions.map(q=>{
      let node=q.answerSelect||q.answerCell||q.answerNumberCell||q.answerInput||q.container;
      const path=[node];
      try{
        while(node.ownerDocument!==document){
          const frame=node.ownerDocument.defaultView?.frameElement;
          if(!frame)break;
          path.unshift(frame);node=frame;
        }
      }catch(_){}
      return [q,path];
    }));
    questions.sort((a, b) => {
      const left=paths.get(a),right=paths.get(b);
      for(let i=0;i<Math.min(left.length,right.length);i++){
        if(left[i]===right[i])continue;
        const p=left[i].compareDocumentPosition(right[i]);
        if(p&Node.DOCUMENT_POSITION_DISCONNECTED)return 0;
        if(p&Node.DOCUMENT_POSITION_FOLLOWING)return -1;
        if(p&Node.DOCUMENT_POSITION_PRECEDING)return 1;
        break;
      }
      return 0;
    });
    return questions.map(attachVisuals);
  }

  window.__MCQ_DETECTOR__ = { collect, text, norm, isVisible, LETTERS, connectCellText, connectCellReadOnly, connectMenuFor, isDelegatedConnectFrame, refreshConnectChoices };
})();
