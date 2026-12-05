const {
  editorInfoField, FuzzySuggestModal, MarkdownRenderChild, MarkdownView, Menu, Modal, Notice, Plugin, TFile,
} = require('obsidian');
const {syntaxTree} = require('@codemirror/language');
const {ViewPlugin} = require('@codemirror/view');

const imageExtensions = /\.(?:png|jpe?g|webp|gif|avif|svg|bmp|ico)$/i;
const marker = /(?:^|\|)图文([左右居])([1-9]\d|100)$/;
const rowMarker = /(?:^|\|)图文并排$/;
const rowLayout = {mode: 'row'};
const nativeSize = /(?:^|\|)\d+(?:x\d+)?$/i;
const modes = {
  right: {label: '图片靠右', key: '右', max: 68},
  left: {label: '图片靠左', key: '左', max: 68},
  center: {label: '独占一行', key: '居', max: 100},
};
const defaultLayout = {mode: 'right', width: 42};
const minWidth = 20;
const embedSelector = '.internal-embed[alt], img[alt]:not(.internal-embed img)';

function unpackAlt(alt) {
  const size = alt.match(nativeSize)?.[0] || '';
  const withoutSize = alt.slice(0, alt.length - size.length);
  const match = withoutSize.match(rowMarker) || withoutSize.match(marker);
  if (!match) return {originalAlt: alt, layout: null};
  const originalAlt = withoutSize.slice(0, -match[0].length);
  const mode = match[1] && Object.keys(modes).find(name => modes[name].key === match[1]);
  return {
    originalAlt: originalAlt ? originalAlt + size : size.replace(/^\|/, ''),
    layout: mode
      ? {mode, width: Math.max(minWidth, Math.min(modes[mode].max, Number(match[2])))}
      : rowLayout,
  };
}

function packAlt(originalAlt, layout) {
  if (!layout) return originalAlt;
  const size = originalAlt.match(nativeSize)?.[0] || '';
  const label = originalAlt.slice(0, originalAlt.length - size.length);
  const setting = layout.mode === 'row' ? '图文并排' : '图文' + modes[layout.mode].key + layout.width;
  return [label, setting, size.replace(/^\|/, '')].filter(Boolean).join('|');
}

function styleEmbeds(root) {
  const rows = new Set(root.querySelectorAll('[data-image-text-row]'));
  for (const el of root.querySelectorAll(embedSelector)) {
    const {layout} = unpackAlt(el.getAttribute('alt'));
    if (layout) {
      if (el.dataset.imageTextWrap !== layout.mode) el.dataset.imageTextWrap = layout.mode;
      if (layout.mode === 'row') {
        rows.add(el.parentElement);
        el.style.removeProperty('--image-text-width');
      } else if (el.style.getPropertyValue('--image-text-width') !== layout.width + '%') {
        el.style.setProperty('--image-text-width', layout.width + '%');
      }
    } else if (el.dataset.imageTextWrap) {
      delete el.dataset.imageTextWrap;
      el.style.removeProperty('--image-text-width');
      el.style.removeProperty('--image-text-ratio');
    }
  }
  for (const row of rows) {
    if (!row.matches('p, .cm-line')) continue;
    row.toggleAttribute('data-image-text-row', styleRow(row));
  }
}

function styleRow(row) {
  const embeds = [...row.children].filter(el => el.dataset.imageTextWrap === 'row');
  if (embeds.length < 2 || row.textContent.replace(/[\s\u200b\uFEFF]/g, '')) return false;
  if ([...row.children].some(el => !embeds.includes(el)
    && !el.matches('.cm-widgetBuffer, br, img.cm-gap'))) return false;
  const images = embeds.map(el => el.matches('img') ? el : el.querySelector('img'));
  if (images.some(img => !img || (img.complete && !img.naturalWidth))) return false;
  for (const [index, img] of images.entries()) {
    const ratio = img.naturalHeight ? img.naturalWidth / img.naturalHeight : 1;
    embeds[index].style.setProperty('--image-text-ratio', ratio);
  }
  return true;
}

// Find the closing delimiter while preserving escaped characters and nested brackets.
function closingIndex(text, start, open, close, destination = false) {
  let depth = 1;
  let quote = '';
  for (let index = start + 1; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (destination && char === '<' && index === start + 1) {
      quote = '>';
      continue;
    }
    if (destination && /['"]/.test(char) && /\s/.test(text[index - 1])) {
      quote = char;
      continue;
    }
    if (char === open) depth++;
    if (char === close && --depth === 0) return index;
  }
  return -1;
}

function parseImage(text) {
  const wiki = /^!\[\[([^|\]\r\n]+)(?:\|([^\]\r\n]*))?\]\]/.exec(text);
  if (wiki) {
    return {
      target: wiki[1],
      alt: wiki[2] || '',
      length: wiki[0].length,
      write: alt => '![[' + wiki[1] + (alt ? '|' + alt : '') + ']]',
    };
  }
  if (!text.startsWith('![')) return null;
  const altEnd = closingIndex(text, 1, '[', ']');
  if (altEnd === -1 || text[altEnd + 1] !== '(') return null;
  const end = closingIndex(text, altEnd + 1, '(', ')', true);
  if (end === -1) return null;
  const destination = text.slice(altEnd + 1, end + 1);
  const [target, angled, regular] = /^\(\s*(?:<([^<>]+)>|((?:\\.|[^\s])+))/.exec(destination.slice(0, -1)) || [];
  if (!target) return null;
  return {
    target: (angled || regular).replace(/\\([() ])/g, '$1'),
    alt: text.slice(2, altEnd),
    length: end + 1,
    write: alt => '![' + alt + ']' + destination,
  };
}

function imagesOnLine(view, line) {
  const images = [];
  syntaxTree(view.state).iterate({
    from: line.from, to: line.to,
    enter(node) {
      if (!/^(?:formatting-embed_|formatting_formatting-image_image_image-marker$)/.test(node.name)) {
        return;
      }
      const image = parseImage(view.state.sliceDoc(node.from, line.to));
      if (image) images.push({...image, from: node.from, to: node.from + image.length});
    },
  });
  return images;
}

function imageAt(view, from, to = from) {
  return imagesOnLine(view, view.state.doc.lineAt(from))
    .findLast(image => image.from <= from && to <= image.to);
}

function rowBlock(doc, from, to, links) {
  const before = doc.sliceString(Math.max(0, from - 2), from);
  const after = doc.sliceString(to, to + 2);
  const prefix = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const suffix = after.startsWith('\n\n') ? '' : !after || after.startsWith('\n') ? '\n' : '\n\n';
  return prefix + links.join(' ') + suffix;
}

class VaultImages extends FuzzySuggestModal {
  constructor(app, onChoose) {
    super(app);
    this.onChoose = onChoose;
    this.setPlaceholder('搜索仓库中的图片…');
    this.emptyStateText = '没有匹配的图片';
  }

  getItems() { return this.app.vault.getFiles().filter(file => imageExtensions.test(file.name)); }
  getItemText(file) { return file.path; }
  onChooseItem(file) { this.onChoose(file); }
}

class LayoutModal extends Modal {
  constructor(app, options) {
    super(app);
    this.options = options;
    this.layout = {...(options.layout?.mode === 'row' ? defaultLayout : options.layout || defaultLayout)};
  }

  onOpen() {
    const {src, name, nearbyText, onApply, editing, canReset, onClose} = this.options;
    this.setTitle(editing ? '图片排版' : '插入混排图片');
    this.modalEl.addClass('image-text-dialog');
    const controls = this.contentEl.createDiv({cls: 'image-text-controls'});
    const buttons = controls.createDiv({cls: 'image-text-modes', attr: {role: 'group', 'aria-label': '环绕方式'}});
    const modeButtons = new Map();
    for (const [mode, {label}] of Object.entries(modes)) {
      const button = buttons.createEl('button', {text: label, attr: {type: 'button'}});
      button.addEventListener('click', () => {
        this.layout.mode = mode;
        this.sync();
      });
      modeButtons.set(mode, button);
    }

    const widthRow = controls.createEl('label', {cls: 'image-text-width-row'});
    widthRow.createSpan({text: '图片宽度'});
    const slider = widthRow.createEl('input', {
      attr: {type: 'range', min: minWidth, step: 1},
    });
    const widthLabel = widthRow.createEl('output');
    slider.addEventListener('input', () => {
      this.layout.width = Number(slider.value);
      this.sync();
    });

    const preview = this.contentEl.createDiv({cls: 'image-text-sample', attr: {'aria-label': '排版预览'}});
    const image = preview.createEl('img', {attr: {src, alt: name}});
    const sampleText = nearbyText || '正文会沿着图片边缘换行。较长的段落会先占用图片旁边的空间，超过图片底部后再恢复页面的完整宽度。';
    preview.createEl('p', {text: sampleText});

    this.sync = () => {
      const {mode} = this.layout;
      const maxWidth = modes[mode].max;
      this.layout.width = Math.min(this.layout.width, maxWidth);
      for (const [value, button] of modeButtons) {
        button.setAttribute('aria-pressed', String(value === mode));
      }
      slider.max = maxWidth;
      slider.value = this.layout.width;
      widthLabel.textContent = this.layout.width + '%';
      image.dataset.imageTextWrap = mode;
      image.style.setProperty('--image-text-width', this.layout.width + '%');
    };
    this.sync();

    const footer = this.contentEl.createDiv({cls: 'modal-button-container image-text-footer'});
    const apply = async layout => {
      for (const button of footer.querySelectorAll('button')) button.disabled = true;
      try {
        await onApply(layout);
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? error.message : '无法保存图片排版。');
        for (const button of footer.querySelectorAll('button')) button.disabled = false;
      }
    };
    if (canReset) {
      const reset = footer.createEl('button', {text: '恢复普通图片'});
      reset.addEventListener('click', () => apply(null));
    }
    const cancel = footer.createEl('button', {text: '取消'});
    cancel.addEventListener('click', () => this.close());
    const submit = footer.createEl('button', {text: editing ? '应用' : '插入图片', cls: 'mod-cta'});
    submit.addEventListener('click', () => apply({...this.layout}));
    this.cleanup = onClose;
  }

  onClose() {
    this.cleanup?.();
    this.contentEl.empty();
  }
}

class ImageRowModal extends Modal {
  constructor(app, images, onApply, cleanup) {
    super(app);
    this.images = images;
    this.onApply = onApply;
    this.cleanup = cleanup;
  }

  onOpen() {
    this.setTitle('并排插入 ' + this.images.length + ' 张图片');
    this.modalEl.addClass('image-text-dialog');
    const preview = this.contentEl.createDiv({cls: 'image-text-sample'});
    const row = preview.createEl('p', {attr: {'aria-label': '并排预览'}});
    for (const {src, name} of this.images) {
      const image = row.createEl('img', {attr: {src, alt: name}});
      image.dataset.imageTextWrap = 'row';
      image.addEventListener('load', () => row.toggleAttribute('data-image-text-row', styleRow(row)));
    }

    const footer = this.contentEl.createDiv({cls: 'modal-button-container image-text-footer'});
    const cancel = footer.createEl('button', {text: '取消'});
    cancel.addEventListener('click', () => this.close());
    const submit = footer.createEl('button', {text: '并排插入', cls: 'mod-cta'});
    submit.addEventListener('click', async () => {
      submit.disabled = cancel.disabled = true;
      try {
        await this.onApply();
        this.close();
      } catch (error) {
        new Notice(error instanceof Error ? error.message : '无法插入图片。');
        submit.disabled = cancel.disabled = false;
      }
    });
  }

  onClose() {
    this.cleanup();
    this.contentEl.empty();
  }
}

module.exports = class ImageTextWrap extends Plugin {
  onload() {
    this.registerMarkdownPostProcessor((el, context) => {
      styleEmbeds(el);
      if (!el.querySelector('[data-image-text-wrap="row"]')) return;
      const lifecycle = new MarkdownRenderChild(el);
      const refresh = () => styleEmbeds(el);
      const observer = new el.win.MutationObserver(refresh);
      observer.observe(el, {subtree: true, childList: true});
      lifecycle.register(() => observer.disconnect());
      lifecycle.registerDomEvent(el, 'load', refresh, true);
      lifecycle.registerDomEvent(el, 'error', refresh, true);
      context.addChild(lifecycle);
    });

    const plugin = this;
    this.registerEditorExtension(ViewPlugin.fromClass(class {
      constructor(view) {
        this.view = view;
        this.refresh = () => styleEmbeds(view.contentDOM);
        this.observer = new view.dom.win.MutationObserver(this.refresh);
        this.observer.observe(view.contentDOM, {
          subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['alt'],
        });
        this.refresh();
        view.contentDOM.addEventListener('load', this.refresh, true);
        view.contentDOM.addEventListener('error', this.refresh, true);
        this.showMenu = event => plugin.handleImageMenu(view, event);
        view.contentDOM.addEventListener('contextmenu', this.showMenu, true);
      }

      // CodeMirror can rewrite line attributes on focus or selection without changing its children.
      docViewUpdate() {
        this.refresh();
      }

      destroy() {
        this.observer.disconnect();
        this.view.contentDOM.removeEventListener('load', this.refresh, true);
        this.view.contentDOM.removeEventListener('error', this.refresh, true);
        this.view.contentDOM.removeEventListener('contextmenu', this.showMenu, true);
        for (const el of this.view.contentDOM.querySelectorAll('[data-image-text-wrap]')) {
          delete el.dataset.imageTextWrap;
          el.style.removeProperty('--image-text-width');
          el.style.removeProperty('--image-text-ratio');
        }
        for (const row of this.view.contentDOM.querySelectorAll('[data-image-text-row]')) {
          row.removeAttribute('data-image-text-row');
        }
      }
    }));

    this.addRibbonIcon('image-plus', '图文混排 · 插入图片', () => {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view?.getMode() !== 'source') {
        new Notice('请先切换到笔记的编辑模式。');
        return;
      }
      this.pickLocal(view.editor, view.file);
    });

    this.addCommand({
      id: 'insert-local-image',
      name: '从本机插入图片',
      editorCallback: (editor, info) => this.pickLocal(editor, info.file),
    });
    this.addCommand({
      id: 'insert-vault-image',
      name: '从仓库插入图片',
      editorCallback: (editor, info) => {
        const insertion = this.captureInsertion(editor, info.file);
        if (!insertion) return;
        new VaultImages(this.app, file => this.composeInsertion(insertion, {
          src: this.app.vault.getResourcePath(file), name: file.name, getFile: () => file,
        })).open();
      },
    });
    this.addCommand({
      id: 'arrange-image-row',
      name: '将选中的图片并排',
      editorCallback: (editor, info) => {
        const view = editor.cm;
        if (!view || !info.file) return;
        const {from, to} = view.state.selection.main;
        const images = this.selectedRow(view, info.file, from, to);
        if (images.length < 2) {
          new Notice('请选中至少两张相邻的图片链接。');
          return;
        }
        this.applyRow(view, images);
      },
    });
    this.addCommand({
      id: 'edit-image-layout',
      name: '设置当前图片排版',
      editorCallback: (editor, info) => {
        const selection = editor.cm?.state.selection.main;
        const image = selection && imageAt(editor.cm, selection.from, selection.to);
        if (!image || !this.editLayout(editor.cm, info.file, image)) {
          new Notice('将光标放在图片链接内，再运行此命令。');
        }
      },
    });
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, info) => {
      const selection = editor.cm?.state.selection.main;
      if (!selection) return;
      const image = imageAt(editor.cm, selection.from, selection.to);
      if (!image || !this.imageSource(info.file, image.target)) return;
      menu.addItem(item => item.setTitle('设置图片排版').setIcon('image')
        .onClick(() => this.editLayout(editor.cm, info.file, image)));
    }));
    this.app.workspace.onLayoutReady(() => {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        if (leaf.view instanceof MarkdownView && leaf.view.getMode() === 'preview') {
          leaf.view.previewMode.rerender(true);
        }
      }
    });
  }

  handleImageMenu(view, event) {
    if (event.shiftKey) return;
    const embed = event.target.closest?.('.image-embed, img:not(.cm-widgetBuffer)');
    if (!embed) return;
    const info = view.state.field(editorInfoField, false);
    const image = imageAt(view, view.posAtDOM(embed));
    if (!image || !info?.file || !this.imageSource(info.file, image.target)) return;

    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu().setUseNativeMenu(false);
    menu.addItem(item => item.setTitle('设置图片排版').setIcon('image')
      .onClick(() => this.editLayout(view, info.file, image)));
    const images = this.selectedRow(view, info.file, image.from, image.from);
    if (images.length >= 2 && images.some(entry => unpackAlt(entry.alt).layout?.mode !== 'row')) {
      const {doc} = view.state;
      menu.addItem(item => item.setTitle('将相邻图片并排').setIcon('gallery-horizontal')
        .onClick(() => {
          if (view.state.doc === doc) this.applyRow(view, images);
        }));
    }
    const layout = unpackAlt(image.alt).layout;
    if (layout) {
      menu.addItem(item => item.setTitle('恢复普通图片')
        .onClick(() => this.editLayout(view, info.file, image, true)));
    }
    menu.showAtMouseEvent(event);
  }

  selectedRow(view, note, from, to) {
    const {doc} = view.state;
    const firstLine = doc.lineAt(from);
    const lastLine = doc.lineAt(to);
    const images = [];
    for (let number = firstLine.number; number <= lastLine.number; number++) {
      images.push(...imagesOnLine(view, doc.line(number)));
    }
    const connected = (left, right) => !doc.sliceString(left.to, right.from).trim();
    let chosen;
    if (from === to) {
      const index = images.findLastIndex(image => image.from <= from && from <= image.to);
      if (index === -1) return [];
      let start = index;
      let end = index + 1;
      while (start > 0 && connected(images[start - 1], images[start])) start--;
      while (end < images.length && connected(images[end - 1], images[end])) end++;
      chosen = images.slice(start, end);
    } else {
      chosen = images.filter(image => from <= image.from && image.to <= to);
      if (!chosen.length || doc.sliceString(from, chosen[0].from).trim()
        || doc.sliceString(chosen.at(-1).to, to).trim()
        || chosen.some((entry, index) => index > 0 && !connected(chosen[index - 1], entry))) return [];
    }
    return chosen.every(image => this.imageSource(note, image.target)) ? chosen : [];
  }

  applyRow(view, images) {
    const {from} = images[0];
    const {to} = images.at(-1);
    const links = images.map(image => image.write(packAlt(unpackAlt(image.alt).originalAlt, rowLayout)));
    this.replaceWithRow(view, from, to, links);
  }

  replaceWithRow(view, from, to, links) {
    const insert = rowBlock(view.state.doc, from, to, links);
    view.dispatch({
      changes: {from, to, insert},
      selection: {anchor: from + insert.length},
      scrollIntoView: true,
      userEvent: 'input',
    });
  }

  imageSource(note, target) {
    if (!note) return null;
    if (/^https?:\/\//i.test(target)) return {src: target, name: '网络图片'};
    let path = target;
    try { path = decodeURIComponent(path); } catch { /* Use the original path. */ }
    const file = this.app.metadataCache.getFirstLinkpathDest(path, note.path);
    if (!(file instanceof TFile) || !imageExtensions.test(file.name)) return null;
    return {src: this.app.vault.getResourcePath(file), name: file.name};
  }

  editLayout(view, note, image, reset = false) {
    const source = this.imageSource(note, image.target);
    if (!source) return false;
    const {originalAlt, layout} = unpackAlt(image.alt);
    const snapshot = view.state.doc;
    const expected = snapshot.sliceString(image.from, image.to);
    const apply = settings => {
      this.checkDocument(view, note, snapshot);
      if (view.state.sliceDoc(image.from, image.to) !== expected) return;
      view.dispatch({
        changes: {from: image.from, to: image.to, insert: image.write(packAlt(originalAlt, settings))},
        scrollIntoView: false,
        userEvent: 'input',
      });
    };
    if (reset) {
      try { apply(null); } catch (error) { new Notice(error.message); }
    } else {
      this.openLayout({
        ...source, layout, editing: true, canReset: Boolean(layout),
        nearbyText: this.nearbyText(snapshot, image.to),
        onApply: apply,
      });
    }
    return true;
  }

  captureInsertion(editor, note) {
    if (!editor.cm || !note) return null;
    const view = editor.cm;
    const {from, to} = view.state.selection.main;
    return {view, note, snapshot: view.state.doc, from, to};
  }

  pickLocal(editor, note) {
    const insertion = this.captureInsertion(editor, note);
    if (!insertion) return;
    const input = insertion.view.dom.ownerDocument.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.png,.jpg,.jpeg,.webp,.gif,.avif,.svg,.bmp,.ico';
    input.addEventListener('change', () => {
      const files = [...input.files];
      if (!files.length) return;
      if (files.some(file => !imageExtensions.test(file.name))) {
        new Notice('请选择常见格式的图片，例如 PNG、JPG、WebP 或 GIF。');
        return;
      }
      const images = files.map(file => ({
        src: URL.createObjectURL(file), name: file.name,
      }));
      const cleanup = () => images.forEach(image => URL.revokeObjectURL(image.src));
      const attachments = [];
      const getFile = async index => {
        attachments[index] ??= await this.saveAttachment(files[index], note);
        return attachments[index];
      };
      if (files.length === 1) {
        this.composeInsertion(insertion, {...images[0], onClose: cleanup, getFile: () => getFile(0)});
        return;
      }
      const {view, snapshot, from} = insertion;
      new ImageRowModal(this.app, images, async () => {
        this.checkDocument(view, note, snapshot);
        const links = [];
        for (let index = 0; index < files.length; index++) {
          const file = await getFile(index);
          this.checkDocument(view, note, snapshot);
          links.push(this.imageLink(file, note, rowLayout));
        }
        this.replaceWithRow(view, from, from, links);
      }, cleanup).open();
    }, {once: true});
    input.hidden = true;
    input.addEventListener('cancel', () => input.remove(), {once: true});
    input.addEventListener('change', () => input.remove(), {once: true});
    input.ownerDocument.body.append(input);
    input.click();
  }

  async saveAttachment(file, note) {
    try {
      const bytes = await file.arrayBuffer();
      const path = await this.app.fileManager.getAvailablePathForAttachment(file.name, note.path);
      return await this.app.vault.createBinary(path, bytes);
    } catch (error) {
      console.error('图文混排：保存附件失败', error);
      throw new Error('无法保存图片附件，请检查附件目录。');
    }
  }

  imageLink(file, note, layout) {
    const parsed = parseImage('!' + this.app.fileManager.generateMarkdownLink(file, note.path));
    if (!parsed) throw new Error('无法生成图片链接。');
    return parsed.write(packAlt(parsed.alt, layout));
  }

  composeInsertion(insertion, {src, name, getFile, onClose}) {
    const {view, note, snapshot, from, to} = insertion;
    this.openLayout({
      src, name, onClose,
      nearbyText: this.nearbyText(snapshot, from),
      onApply: async layout => {
        this.checkDocument(view, note, snapshot);
        const file = await getFile();
        this.checkDocument(view, note, snapshot);
        const embed = this.imageLink(file, note, layout);

        // Keep selected prose and insert the image before it.
        const next = snapshot.sliceString(from, from + 1);
        const separator = next && !/\s/.test(next) ? ' ' : '';
        view.dispatch({
          changes: {from, insert: embed + separator},
          selection: {anchor: from + embed.length + separator.length, head: to + embed.length + separator.length},
          scrollIntoView: true,
          userEvent: 'input',
        });
      },
    });
  }

  openLayout(options) {
    const modal = new LayoutModal(this.app, options);
    modal.open();
  }

  nearbyText(doc, at) {
    return doc.sliceString(at, Math.min(doc.length, at + 210))
      .split(/\n\s*#/)[0].replace(/^\s+/, '').trim();
  }

  checkDocument(view, note, snapshot) {
    if (!view.dom.isConnected || view.state.field(editorInfoField, false)?.file !== note
      || view.state.doc !== snapshot) {
      throw new Error('笔记在对话框打开后有变动，请重新打开排版设置。');
    }
  }
};
