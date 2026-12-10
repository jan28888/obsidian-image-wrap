const {
  editorInfoField, editorLivePreviewField, FuzzySuggestModal, MarkdownRenderChild, MarkdownView,
  Menu, Modal, Notice, normalizePath, Plugin, setIcon, TFile,
} = require('obsidian');
const {syntaxTree} = require('@codemirror/language');
const {Prec, StateEffect, StateField, MapMode} = require('@codemirror/state');
const {Decoration, EditorView, ViewPlugin, WidgetType, keymap} = require('@codemirror/view');

const imageExtensions = /\.(?:png|jpe?g|webp|gif|avif|svg|bmp|ico)$/i;
const nativeSize = /(?:^|\|)(\d+)(?:x(\d+))?$/i;
const appearanceTag = /(?:^|\|)画面(0|90|180|270)转(\d{1,2}),(\d{1,2}),(\d{1,2}),(\d{1,2})裁$/;
const layoutTag = /(?:^|\|)图文(?:并排|([左右居])([1-9]\d|100)|组合(\d{1,2})列(\d{1,2})距(?:(\d{1,2})行距)?(\d{2,3})宽([左右居])?(等高)?)$/;
const englishAppearanceTag = /(?:^|\|)rotate=(0|90|180|270),crop=(\d{1,2}),(\d{1,2}),(\d{1,2}),(\d{1,2})$/;
const englishLayoutTag = /(?:^|\|)layout=(?:row|(left|right|center),width=([1-9]\d|100)|grid,columns=(\d{1,2}),column-gap=(\d{1,2}),row-gap=(\d{1,2}),width=(\d{2,3}),align=(left|right|center)(,equal-height)?(?:,wrap=(left|right))?)$/;
const defaultLayout = {mode: 'right', width: 42};
const minWidth = 20;
const pastedImageLabel = 'Pasted image';
const modes = {
  left: {label: '图片靠左', tag: '左', max: 68},
  right: {label: '图片靠右', tag: '右', max: 68},
  center: {label: '独占一行', tag: '居', max: 100},
};
const gridLimits = {columns: [1, 8], columnGap: [0, 48], rowGap: [0, 48], width: [20, 100]};
const defaultGrid = {columnGap: 12, rowGap: 12, alignment: 'center', equalHeight: false, wrap: 'none'};
const clamp = (value, [min, max]) => Math.max(min, Math.min(max, Math.round(value)));
const gridMaxWidth = wrap => wrap === 'left' || wrap === 'right' ? modes[wrap].max : gridLimits.width[1];

function imageMode(tag) {
  return Object.hasOwn(modes, tag) ? tag : Object.keys(modes).find(key => modes[key].tag === tag);
}

function unpackAlt(alt) {
  const size = alt.match(nativeSize);
  const withoutSize = size ? alt.slice(0, size.index) : alt;
  const frame = withoutSize.match(englishAppearanceTag) || withoutSize.match(appearanceTag);
  const crop = frame?.slice(2).map(Number);
  const appearance = crop && crop[0] + crop[2] <= 95 && crop[1] + crop[3] <= 95
    ? {rotation: Number(frame[1]), crop} : null;
  const labelWithLayout = appearance ? withoutSize.slice(0, frame.index) : withoutSize;
  const match = labelWithLayout.match(englishLayoutTag) || labelWithLayout.match(layoutTag);
  const label = match ? labelWithLayout.slice(0, match.index) : labelWithLayout;
  let layout = null;
  if (match) {
    const mode = imageMode(match[1]);
    layout = mode ? {mode, width: Math.max(20, Math.min(modes[mode].max, Number(match[2])))} : {mode: 'row'};
    if (match[3]) layout = {
      mode: 'grid',
      columns: clamp(Number(match[3]), gridLimits.columns),
      columnGap: clamp(Number(match[4]), gridLimits.columnGap),
      rowGap: clamp(Number(match[5] ?? match[4]), gridLimits.rowGap),
      width: clamp(Number(match[6]), [gridLimits.width[0], gridMaxWidth(match[9])]),
      alignment: imageMode(match[7]) || defaultGrid.alignment,
      equalHeight: Boolean(match[8]),
      wrap: match[9] || defaultGrid.wrap,
    };
  }
  return {label, size, layout, appearance};
}

function packAlt(alt, layout, options = {}) {
  const {label, size, appearance} = unpackAlt(alt);
  let marker = '';
  if (layout?.mode === 'grid') {
    marker = 'layout=grid,columns=' + layout.columns + ',column-gap=' + layout.columnGap
      + ',row-gap=' + layout.rowGap + ',width=' + layout.width + ',align=' + layout.alignment;
    if (layout.equalHeight) marker += ',equal-height';
    if (layout.wrap === 'left' || layout.wrap === 'right') marker += ',wrap=' + layout.wrap;
  } else if (layout?.mode === 'row') marker = 'layout=row';
  else if (layout) marker = 'layout=' + layout.mode + ',width=' + layout.width;
  const visual = Object.hasOwn(options, 'appearance') ? options.appearance : appearance;
  const frame = visual && (visual.rotation || visual.crop.some(Boolean))
    ? 'rotate=' + visual.rotation + ',crop=' + visual.crop.join(',') : '';
  const description = label === '粘贴的图片' ? pastedImageLabel : label;
  return [description, marker, frame, options.width ?? size?.[0].replace(/^\|/, '')].filter(Boolean).join('|');
}

function sameGroupLayout(layout, other) {
  return other?.mode === layout.mode && other.columns === layout.columns
    && other.columnGap === layout.columnGap && other.rowGap === layout.rowGap && other.width === layout.width
    && other.alignment === layout.alignment && other.equalHeight === layout.equalHeight && other.wrap === layout.wrap;
}

function imageGroupRuns(images, adjacent) {
  const runs = [];
  for (let first = 0; first < images.length;) {
    const layout = unpackAlt(images[first].alt).layout;
    let end = first + 1;
    if (layout?.mode === 'row' || layout?.mode === 'grid') {
      while (end < images.length && adjacent(images[end - 1], images[end])
        && sameGroupLayout(layout, unpackAlt(images[end].alt).layout)) end++;
      if (end - first > 1) runs.push({images: images.slice(first, end), layout});
    }
    first = end;
  }
  return runs;
}

// Match a closing delimiter without consuming nested or escaped delimiters.
function closingIndex(text, start, open, close) {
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
    if (open === '(' && char === '<' && /^\s*$/.test(text.slice(start + 1, index))) {
      quote = '>';
      continue;
    }
    if (open === '(' && /['"]/.test(char) && /\s/.test(text[index - 1])) {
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
      wiki: true, target: wiki[1], alt: wiki[2] || '', length: wiki[0].length,
      write: alt => '![[' + wiki[1] + (alt ? '|' + alt : '') + ']]',
    };
  }
  if (!text.startsWith('![')) return null;
  const altEnd = closingIndex(text, 1, '[', ']');
  if (altEnd === -1 || text[altEnd + 1] !== '(') return null;
  const end = closingIndex(text, altEnd + 1, '(', ')');
  if (end === -1) return null;
  const destination = text.slice(altEnd + 1, end + 1);
  const target = /^\(\s*(?:<([^<>]+)>|((?:\\.|[^\s])+))/.exec(destination.slice(0, -1));
  if (!target) return null;
  return {
    target: (target[1] || target[2]).replace(/\\([() ])/g, '$1'),
    alt: text.slice(2, altEnd), length: end + 1,
    write: alt => '![' + alt + ']' + destination,
  };
}

function imagesOnLine(view, line) {
  return imagesBetween(view.state, line.from, line.to);
}

function imagesBetween(state, from, to) {
  const images = [];
  syntaxTree(state).iterate({
    from, to,
    enter(node) {
      if (!/^(?:formatting-embed_|formatting_formatting-image_image_image-marker$)/.test(node.name)) {
        return;
      }
      if (node.from < from || node.from >= to) return;
      const image = parseImage(state.sliceDoc(node.from, state.doc.lineAt(node.from).to));
      if (image) images.push({...image, from: node.from, to: node.from + image.length});
      return false;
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
    this.layout = {...(['row', 'grid'].includes(options.layout?.mode) ? defaultLayout : options.layout || defaultLayout)};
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

const toggleImage = StateEffect.define();
const refreshImages = StateEffect.define();
const selectedImages = StateField.define({
  create: () => new Set(),
  update(previous, transaction) {
    let selected = previous;
    if (transaction.docChanged && selected.size) {
      selected = new Set([...selected].map(from => transaction.changes.mapPos(from, 1, MapMode.TrackAfter))
        .filter(from => from != null));
    }
    for (const effect of transaction.effects) {
      if (!effect.is(toggleImage)) continue;
      if (effect.value === null) {
        selected = new Set();
      } else {
        selected = new Set(selected);
        if (!selected.delete(effect.value)) selected.add(effect.value);
      }
    }
    return selected;
  },
});

const revealImage = StateEffect.define();
const revealedImage = StateField.define({
  create: () => null,
  update(range, transaction) {
    if (range && transaction.docChanged) {
      range = {from: transaction.changes.mapPos(range.from, -1), to: transaction.changes.mapPos(range.to, 1)};
    }
    for (const effect of transaction.effects) if (effect.is(revealImage)) range = effect.value;
    const {from, to} = transaction.newSelection.main;
    return range && from >= range.from && to <= range.to ? range : null;
  },
});

function imageEditor(plugin) {
  const images = ViewPlugin.fromClass(class {
    constructor(view) {
      this.build(view);
    }

    update(update) {
      const {state, startState} = update;
      if (update.docChanged) plugin.mapPastes(update.view, update.changes);
      if (update.docChanged || update.viewportChanged || syntaxTree(state) !== syntaxTree(startState)
        || state.field(editorLivePreviewField, false) !== startState.field(editorLivePreviewField, false)
        || state.field(editorInfoField, false)?.file !== startState.field(editorInfoField, false)?.file
        || state.field(selectedImages) !== startState.field(selectedImages)
        || state.field(revealedImage) !== startState.field(revealedImage)
        || update.transactions.some(tr => tr.effects.some(effect => effect.is(refreshImages)))) {
        this.build(update.view);
      }
    }

    build(view) {
      const {state} = view;
      this.decorations = this.atomic = Decoration.none;
      const note = state.field(editorInfoField, false)?.file;
      if (!note || !state.field(editorLivePreviewField, false)) return;
      const {doc} = state;
      const from = doc.lineAt(view.viewport.from).from;
      const to = doc.lineAt(view.viewport.to).to;
      const images = imagesBetween(state, from, to);
      const runs = imageGroupRuns(images, (left, right) =>
        doc.lineAt(left.from).number === doc.lineAt(right.from).number
        && !state.sliceDoc(left.to, right.from).trim());
      const groups = new Map(runs.map(run => [run.images[0].from, run]));
      const decorations = [];
      const atomic = [];
      const selected = state.field(selectedImages);
      const revealed = state.field(revealedImage);
      for (let index = 0; index < images.length; index++) {
        const image = images[index];
        const group = groups.get(image.from);
        const entries = group?.images || [image];
        const sources = entries.map(entry => plugin.imageSource(note, entry.target));
        if (sources.some(source => !source)) continue;
        const end = entries.at(-1).to;
        const active = revealed && entries.find(entry => entry.from === revealed.from);
        const widget = new ImageWidget(plugin, note, entries, sources, group?.layout,
          entries.map(entry => selected.has(entry.from)), selected.size, state.sliceDoc(image.from, end));
        if (active) {
          decorations.push(Decoration.mark({class: 'image-text-source-link'}).range(active.from, active.to));
          if (group) {
            for (const entry of entries) {
              if (entry !== active) atomic.push(Decoration.replace({}).range(entry.from, entry.to));
            }
            const preview = new ImageWidget(plugin, note, entries, sources, group.layout,
              [], 0, state.sliceDoc(image.from, end), true);
            decorations.push(Decoration.widget({widget: preview, side: 1}).range(doc.lineAt(end).to));
          }
        } else atomic.push(Decoration.replace({widget}).range(image.from, end));
        index += entries.length - 1;
      }
      this.decorations = Decoration.set([...decorations, ...atomic], true);
      this.atomic = Decoration.set(atomic, true);
    }
  }, {decorations: value => value.decorations});
  return [
    selectedImages,
    revealedImage,
    Prec.highest(images),
    Prec.high(keymap.of([{key: 'Escape', run: view => {
      if (!view.state.field(revealedImage)) return false;
      view.dispatch({effects: revealImage.of(null)});
      return true;
    }}])),
    EditorView.atomicRanges.of(view => view.plugin(images)?.atomic || Decoration.none),
  ];
}

class ImageWidget extends WidgetType {
  constructor(plugin, note, images, sources, group, selected, selectedCount, markdown, preview = false) {
    super();
    Object.assign(this, {plugin, note, images, sources, group, selected, selectedCount, markdown, preview});
  }

  eq(other) {
    return this.note === other.note && this.images[0].from === other.images[0].from
      && this.markdown === other.markdown && this.sources.every((source, index) => source.src === other.sources[index]?.src)
      && this.preview === other.preview && this.selectedCount === other.selectedCount && this.selected.every((value, index) => value === other.selected[index]);
  }

  toDOM(view) {
    const root = view.dom.ownerDocument.createElement('span');
    this.plugin.mountImages(root, this.images, this.sources, this.group,
      this.preview ? undefined : {view, note: this.note, selected: this.selected});
    if (this.preview) root.classList.add('image-text-source-preview');
    return root;
  }
}

function renderReadingImages(root, plugin, restore) {
  // Process each rendered paragraph independently so prose and block boundaries keep their place.
  const containers = [root, ...root.querySelectorAll('p, li')];
  for (const container of containers) {
    const images = [];
    for (const child of container.children) {
      if (child.classList.contains('image-text-media') || child.classList.contains('image-text-group')) continue;
      if (!child.matches('.internal-embed[alt], img[alt]')) continue;
      const img = child.matches('img') ? child : child.querySelector('img');
      if (!img) continue;
      const alt = child.getAttribute('alt') || img.getAttribute('alt') || '';
      images.push({child, alt, src: img.getAttribute('src'), name: img.getAttribute('alt') || ''});
    }
    const groups = imageGroupRuns(images, (left, right) => {
      let node = left.child.nextSibling;
      while (node?.nodeType === 3 && !node.textContent.trim()) node = node.nextSibling;
      return node === right.child;
    });
    const grouped = new Set();
    for (const {images: entries, layout} of groups) {
      const wrapper = container.ownerDocument.createElement('span');
      entries[0].child.before(wrapper);
      restore.push(() => wrapper.remove());
      plugin.mountImages(wrapper, entries, entries, layout);
      for (const entry of entries) {
        grouped.add(entry);
        stashReadingImage(entry.child, restore);
      }
    }
    for (const entry of images) {
      if (grouped.has(entry)) continue;
      const {layout, appearance} = unpackAlt(entry.alt);
      if (!appearance && !modes[layout?.mode]) continue;
      const wrapper = container.ownerDocument.createElement('span');
      plugin.mountImages(wrapper, [entry], [entry]);
      entry.child.before(wrapper);
      restore.push(() => wrapper.remove());
      stashReadingImage(entry.child, restore);
    }
  }
}

function stashReadingImage(image, restore) {
  const anchor = image.ownerDocument.createComment('');
  image.replaceWith(anchor);
  restore.push(() => anchor.replaceWith(image));
}

function paintFrame(frame, image, appearance) {
  if (!image.naturalHeight) return 1;
  const {rotation, crop: [left, top, right, bottom]} = appearance;
  const visibleWidth = (100 - left - right) / 100;
  const visibleHeight = (100 - top - bottom) / 100;
  const turned = rotation % 180 !== 0;
  const horizontal = turned ? image.naturalHeight : image.naturalWidth;
  const vertical = turned ? image.naturalWidth : image.naturalHeight;
  const ratio = horizontal * visibleWidth / (vertical * visibleHeight);
  frame.style.setProperty('--image-frame-ratio', ratio);
  frame.style.setProperty('--image-frame-natural-width', horizontal * visibleWidth + 'px');
  image.style.width = 100 * image.naturalWidth / horizontal / visibleWidth + '%';
  image.style.left = (50 - left) / visibleWidth + '%';
  image.style.top = (50 - top) / visibleHeight + '%';
  image.style.transform = 'translate(-50%, -50%) rotate(' + rotation + 'deg)';
  return ratio;
}

function mediaFrame(parent, source, alt, appearance, nativeDimensions) {
  const frame = parent.createSpan({cls: 'image-text-frame'});
  const [, width, height] = nativeDimensions || [];
  if (width) frame.style.setProperty('--image-native-width', width + 'px');
  const image = frame.createEl('img', {attr: {src: source.src, alt, draggable: 'false'}});
  if (height && !appearance) image.style.height = height + 'px';
  const paint = () => {
    frame.classList.toggle('image-text-cropped', Boolean(appearance));
    const ratio = appearance ? paintFrame(frame, image, appearance) : image.naturalWidth / image.naturalHeight;
    if (Number.isFinite(ratio) && ratio > 0) parent.style.setProperty('--image-ratio', ratio);
  };
  image.addEventListener('load', paint);
  paint();
  return {frame, image, setAppearance(value) { appearance = value; paint(); }};
}

function groupSettings(root, layout) {
  root.dataset.wrap = layout.wrap;
  root.dataset.align = layout.alignment;
  root.classList.toggle('image-text-equal', layout.equalHeight);
  root.style.setProperty('--image-width', layout.width + '%');
  root.style.setProperty('--image-column-gap', layout.columnGap + 'px');
  root.style.setProperty('--image-row-gap', layout.rowGap + 'px');
}

function action(parent, label, icon, onClick, cls = 'image-text-action') {
  const button = parent.createEl('button', {cls, attr: {type: 'button', 'aria-label': label, title: label}});
  setIcon(button, icon);
  // Keep the editor caret in the document and suppress Obsidian's image/line click handlers.
  button.addEventListener('pointerdown', event => event.stopPropagation());
  button.addEventListener('mousedown', event => event.preventDefault());
  if (onClick) button.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    onClick(event);
  });
  return button;
}

function dragAdjustment(button, onStart) {
  button.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const adjustment = onStart(event);
    if (!adjustment) return;
    event.preventDefault();
    event.stopPropagation();
    const win = button.ownerDocument.defaultView;
    const controller = new win.AbortController();
    const options = {capture: true, signal: controller.signal};
    const update = pointer => {
      if (pointer.pointerId === event.pointerId) adjustment.preview(pointer);
    };
    const finish = pointer => {
      if (pointer.pointerId !== event.pointerId) return;
      controller.abort();
      if (pointer.type === 'pointerup') {
        pointer.preventDefault();
        pointer.stopPropagation();
        adjustment.preview(pointer);
        adjustment.apply();
      } else adjustment.cancel();
    };
    win.addEventListener('pointermove', update, options);
    win.addEventListener('pointerup', finish, options);
    win.addEventListener('pointercancel', finish, options);
    win.addEventListener('blur', () => {
      controller.abort();
      adjustment.cancel();
    }, options);
  });
}

function dialogActions(modal, apply, extra) {
  const footer = modal.contentEl.createDiv({cls: 'modal-button-container image-text-footer'});
  const run = async operation => {
    const buttons = [...footer.querySelectorAll('button')];
    buttons.forEach(button => button.disabled = true);
    try {
      await operation();
      modal.close();
    } catch (error) {
      new Notice(error.message);
      buttons.forEach(button => button.disabled = false);
    }
  };
  if (extra) footer.createEl('button', {text: extra.label}).onclick = () => run(extra.apply);
  footer.createEl('button', {text: '取消'}).onclick = () => modal.close();
  footer.createEl('button', {text: '应用', cls: 'mod-cta'}).onclick = () => run(apply);
}

class GroupModal extends Modal {
  constructor(plugin, sources, images, layout, apply, reset, cleanup) {
    super(plugin.app);
    Object.assign(this, {plugin, sources, images, layout: {...layout}, apply, reset, cleanup});
  }

  onOpen() {
    this.setTitle('设置组合');
    this.modalEl.addClass('image-text-dialog', 'image-text-grid-dialog');
    const controls = this.contentEl.createDiv({cls: 'image-text-grid-controls'});
    const preview = this.contentEl.createDiv({cls: 'image-text-sample'});
    const render = () => {
      width.max = gridMaxWidth(this.layout.wrap);
      this.layout.width = Math.min(Number(width.max), this.layout.width);
      width.value = this.layout.width;
      preview.empty();
      this.plugin.mountImages(preview.createSpan(), this.images, this.sources, this.layout);
      if (this.layout.wrap !== 'none') preview.createEl('p', {
        text: '正文沿组合的边缘流动。经过组合底部后，文字恢复到段落的完整宽度。组合中的图片保持设定好的顺序和间距。'.repeat(2),
      });
    };
    const field = (key, title, form) => {
      const label = controls.createEl('label');
      label.createSpan({text: title});
      const input = form(label);
      input.value = this.layout[key];
      input.addEventListener('change', () => {
        this.layout[key] = input.type === 'checkbox' ? input.checked
          : input.type === 'number' ? clamp(Number(input.value || input.min), [Number(input.min), Number(input.max)])
            : input.value;
        if (input.type === 'number') input.value = this.layout[key];
        render();
      });
      return input;
    };
    const number = (key, title, limits) => field(key, title, label => label.createEl('input', {
      attr: {type: 'number', min: limits[0], max: limits[1], step: 1},
    }));
    const select = (key, title, values) => field(key, title, label => {
      const input = label.createEl('select', {cls: 'dropdown'});
      for (const [value, text] of Object.entries(values)) input.createEl('option', {text, value});
      return input;
    });
    number('columns', '列数', gridLimits.columns);
    const width = number('width', '组合宽度 %', gridLimits.width);
    number('columnGap', '横向间距 px', gridLimits.columnGap);
    number('rowGap', '纵向间距 px', gridLimits.rowGap);
    select('alignment', '组合对齐', {left: '左对齐', center: '居中对齐', right: '右对齐'});
    select('wrap', '文字环绕', {none: '独占一行', left: '组合靠左', right: '组合靠右'});
    field('equalHeight', '同行等高', label => label.createEl('input', {attr: {type: 'checkbox'}}))
      .checked = this.layout.equalHeight;
    render();
    dialogActions(this, () => this.apply(this.layout), this.reset && {label: '取消组合', apply: this.reset});
  }

  onClose() {
    this.cleanup?.();
    this.contentEl.empty();
  }
}

class CropModal extends Modal {
  constructor(app, source, appearance, apply) {
    super(app);
    Object.assign(this, {source, apply, layout: {rotation: appearance?.rotation || 0, crop: [...(appearance?.crop || [0, 0, 0, 0])]}});
  }

  onOpen() {
    this.setTitle('裁剪与旋转');
    this.modalEl.addClass('image-text-dialog');
    const preview = this.contentEl.createDiv({cls: 'image-text-crop-preview'});
    const {image} = mediaFrame(preview, this.source, this.source.name);
    const shade = preview.createSpan({cls: 'image-text-crop-shade'});
    const controls = this.contentEl.createDiv({cls: 'image-text-grid-controls'});
    const sync = () => {
      const {rotation, crop: [left, top, right, bottom]} = this.layout;
      const turned = rotation % 180 !== 0;
      if (image.naturalHeight) {
        const width = turned ? image.naturalHeight : image.naturalWidth;
        const height = turned ? image.naturalWidth : image.naturalHeight;
        preview.style.width = Math.min(420, 235 * width / height, width) + 'px';
        preview.style.aspectRatio = width + ' / ' + height;
        image.style.width = 100 * image.naturalWidth / width + '%';
      }
      image.style.transform = 'translate(-50%, -50%) rotate(' + rotation + 'deg)';
      shade.style.inset = [top, right, bottom, left].map(value => value + '%').join(' ');
      controls.querySelectorAll('input').forEach((input, index) => {
        input.max = 95 - this.layout.crop[(index + 2) % 4];
        input.value = this.layout.crop[index];
        input.nextElementSibling.textContent = input.value + '%';
      });
    };
    image.addEventListener('load', sync);
    ['左侧', '顶部', '右侧', '底部'].forEach((side, index) => {
      const row = controls.createEl('label');
      row.createSpan({text: side});
      const slider = row.createEl('input', {attr: {type: 'range', min: 0, max: 95}});
      row.createEl('output');
      slider.addEventListener('input', () => {
        this.layout.crop[index] = Number(slider.value);
        sync();
      });
      const handle = action(shade, '拖动' + side + '裁剪边界', 'grip', null, 'image-text-crop-edge edge-' + index);
      dragAdjustment(handle, start => {
        const before = this.layout.crop[index];
        const bounds = preview.getBoundingClientRect();
        const horizontal = index % 2 === 0;
        const coordinate = horizontal ? 'clientX' : 'clientY';
        const sign = index < 2 ? 1 : -1;
        return {
          preview: pointer => {
            const span = horizontal ? bounds.width : bounds.height;
            this.layout.crop[index] = clamp(before + sign * 100 * (pointer[coordinate] - start[coordinate]) / span,
              [0, 95 - this.layout.crop[(index + 2) % 4]]);
            sync();
          },
          apply: () => {},
          cancel: () => { this.layout.crop[index] = before; sync(); },
        };
      });
    });
    const rotate = delta => {
      this.layout.rotation = (this.layout.rotation + delta + 360) % 360;
      const crop = this.layout.crop;
      this.layout.crop = delta > 0 ? [crop[3], crop[0], crop[1], crop[2]] : [crop[1], crop[2], crop[3], crop[0]];
      sync();
    };
    action(controls, '逆时针旋转 90°', 'rotate-ccw', () => rotate(-90));
    action(controls, '顺时针旋转 90°', 'rotate-cw', () => rotate(90));
    sync();
    dialogActions(this, () => this.apply(this.layout), {label: '恢复原图', apply: () => this.apply(null)});
  }

  onClose() { this.contentEl.empty(); }
}

module.exports = class ImageTextWrap extends Plugin {
  async onload() {
    this.data = await this.loadData() || {};
    const savedGrid = this.data.lastGrid;
    this.lastGrid = savedGrid?.mode === 'grid' ? unpackAlt(packAlt('', savedGrid)).layout : undefined;
    this.attachmentQueue = Promise.resolve();
    this.pendingPastes = new WeakMap();
    this.settingsQueue = Promise.resolve();
    this.registerMarkdownPostProcessor((el, context) => {
      if (!el.querySelector('.internal-embed[alt], img[alt]')) return;
      const lifecycle = new MarkdownRenderChild(el);
      const restore = [];
      const refresh = () => renderReadingImages(el, this, restore);
      const observer = new el.win.MutationObserver(refresh);
      observer.observe(el, {subtree: true, childList: true, attributes: true, attributeFilter: ['alt']});
      lifecycle.register(() => {
        observer.disconnect();
        for (const reset of restore) reset();
      });
      context.addChild(lifecycle);
      refresh();
    });

    this.registerEditorExtension(imageEditor(this));
    this.registerEvent(this.app.workspace.on('editor-paste', (event, editor, info) => {
      this.pasteImages(event, editor, info.file);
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
        this.applyGroup(view, info.file, images, {mode: 'row'});
      },
    });
    this.addCommand({
      id: 'combine-selected-images',
      name: '组合选中的图片',
      editorCallback: (editor, info) => {
        const view = editor.cm;
        if (!view || !info.file) return;
        const picked = this.pickedImages(view, info.file);
        const {from, to} = view.state.selection.main;
        const images = picked.length >= 2 ? picked : this.selectedRow(view, info.file, from, to);
        if (images.length < 2) {
          new Notice('请先选择至少两张图片。');
          return;
        }
        this.applyGroup(view, info.file, images, this.newGrid(images.length));
      },
    });
    this.addCommand({
      id: 'edit-image-layout',
      name: '设置当前图片排版',
      editorCallback: (editor, info) => {
        const selection = editor.cm?.state.selection.main;
        const image = selection && imageAt(editor.cm, selection.from, selection.to);
        const group = image && this.groupAt(editor.cm, image);
        if (group) this.openGroup(editor.cm, info.file, group.images, group.layout);
        else if (!image || !this.editLayout(editor.cm, info.file, image)) {
          new Notice('将光标放在图片链接内，再运行此命令。');
        }
      },
    });
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, info) => {
      const selection = editor.cm?.state.selection.main;
      if (!selection) return;
      const image = imageAt(editor.cm, selection.from, selection.to);
      if (!image || !this.imageSource(info.file, image.target)) return;
      this.addImageMenu(menu, editor.cm, info.file, image, this.groupAt(editor.cm, image));
    }));
    this.registerEvent(this.app.metadataCache.on('changed', file => {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (view.file === file && view.editor?.cm) view.editor.cm.dispatch({effects: refreshImages.of(null)});
      }
    }));
    this.app.workspace.onLayoutReady(() => {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        if (leaf.view instanceof MarkdownView && leaf.view.getMode() === 'preview') {
          leaf.view.previewMode.rerender(true);
        } else if (leaf.view.editor?.cm) {
          leaf.view.editor.cm.dispatch({effects: refreshImages.of(null)});
        }
      }
    });
  }

  mountImages(root, images, sources, group, editor) {
    if (!group) {
      const media = this.mountImage(root, images[0], sources[0], editor, null, 0);
      if (!editor) return media;
      const image = images[0];
      const {layout} = unpackAlt(image.alt);
      const handle = action(media, '拖动调整图片宽度', 'scaling', null, 'image-text-handle image-text-resize');
      dragAdjustment(handle, event => {
        const width = media.closest('.cm-content').clientWidth;
        if (!modes[layout?.mode]) {
          const frame = media.querySelector('.image-text-frame');
          const previousWidth = frame.style.getPropertyValue('--image-native-width');
          const picture = frame.querySelector('img');
          const previousHeight = picture.style.height;
          const original = frame.getBoundingClientRect().width;
          return this.layoutDrag(editor, {width: original}, (pointer, settings) => {
            if (pointer.clientX === event.clientX) { settings.width = original; return; }
            settings.width = clamp(original + pointer.clientX - event.clientX, [24, width]);
          }, settings => {
            const value = settings.width === original ? previousWidth : settings.width + 'px';
            frame.style.setProperty('--image-native-width', value);
            picture.style.height = settings.width === original ? previousHeight : '';
          }, settings => this.applyImage(editor.view, editor.note, image, layout, {width: settings.width}));
        }
        const change = (pointer, settings) => {
          const direction = settings.mode === 'right' ? -1 : 1;
          settings.width = clamp(layout.width + direction * (pointer.clientX - event.clientX) * 100 / width,
            [minWidth, modes[settings.mode].max]);
        };
        return this.layoutDrag(editor, layout, change, settings => {
          media.style.setProperty('--image-text-width', settings.width + '%');
        }, settings => this.applyImage(editor.view, editor.note, image, settings));
      });
      return media;
    }

    const layout = group.mode === 'row' ? this.legacyGrid(images.length) : group;
    root.className = 'image-text-group';
    groupSettings(root, layout);
    const cards = root.createSpan({cls: 'image-text-rows'});
    const columns = layout.columns;
    const controls = {images, layout, root};
    for (let offset = 0; offset < images.length; offset += columns) {
      const row = cards.createSpan({cls: 'image-text-group-row'});
      const length = Math.min(columns, images.length - offset);
      row.style.setProperty('--image-row-fraction', length / columns);
      for (let index = offset; index < offset + length; index++) {
        const media = row.createSpan();
        this.mountImage(media, images[index], sources[index], editor, controls, index);
        if (editor && index > offset) this.gapHandle(media, 'columnGap', editor, images, layout, root);
      }
      if (editor && offset > 0) this.gapHandle(row, 'rowGap', editor, images, layout, root);
    }

    if (!editor) return root;
    const handle = action(root, '拖动调整组合宽度', 'scaling', null, 'image-text-handle image-text-resize');
    dragAdjustment(handle, event => {
      const width = root.closest('.cm-content').clientWidth;
      const change = (pointer, settings) => {
        const direction = settings.wrap === 'right' ? -1 : 1;
        settings.width = clamp(layout.width + direction * (pointer.clientX - event.clientX) * 100 / width,
          [gridLimits.width[0], gridMaxWidth(settings.wrap)]);
      };
      return this.layoutDrag(editor, layout, change, settings => groupSettings(root, settings),
        settings => this.applyGroup(editor.view, editor.note, images, settings));
    });
    return root;
  }

  mountImage(media, image, source, editor, group, index) {
    const {label, layout, appearance, size} = unpackAlt(image.alt);
    media.className = 'image-text-media';
    if (!group && modes[layout?.mode]) {
      media.dataset.imageTextWrap = layout.mode;
      media.style.setProperty('--image-text-width', layout.width + '%');
    }
    mediaFrame(media, source, label || source.name, appearance, !group && !modes[layout?.mode] ? size : null);
    if (!editor) return media;

    const {view, note, selected} = editor;
    if (selected[index]) media.classList.add('image-text-selected');
    const select = () => view.dispatch({effects: toggleImage.of(image.from)});
    const toolbox = media.createSpan({cls: 'image-text-toolbar', attr: {role: 'group', 'aria-label': '图片操作'}});
    if (group) action(toolbox, '设置组合', 'layout-grid', () => this.openGroup(view, note, group.images, group.layout));
    else action(toolbox, '设置图片排版', 'panel-top', () => this.editLayout(view, note, image));
    action(toolbox, '放大图片', 'zoom-in', () => this.zoomImage(source, label, appearance));
    action(toolbox, '编辑当前图片', 'code-xml', () => this.editLink(view, note, image));
    const selectButton = action(toolbox, '选择图片', selected[index] ? 'square-check' : 'square', select);
    selectButton.setAttribute('aria-pressed', String(selected[index]));
    const selectedCount = view.state.field(selectedImages).size;
    if (selected[index] && selectedCount >= 2) {
      action(toolbox, '组合选中的图片', 'images', () => this.combineSelected(view, note));
    }

    media.addEventListener('mousedown', event => {
      if ((event.metaKey || event.ctrlKey) && event.button === 0) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    media.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey) {
        event.stopPropagation();
        select();
      }
    });
    media.addEventListener('contextmenu', event => this.handleImageMenu(view, note, image, group, event));
    if (group) this.enableReorder(media, index, editor, group);
    return media;
  }

  gapHandle(parent, key, editor, images, layout, root) {
    const horizontal = key === 'columnGap';
    const handle = action(parent, horizontal ? '拖动横向间距' : '拖动纵向间距',
      horizontal ? 'move-horizontal' : 'move-vertical', null,
      'image-text-handle image-text-gap ' + (horizontal ? 'gap-inline' : 'gap-block'));
    dragAdjustment(handle, event => {
      const coordinate = horizontal ? 'clientX' : 'clientY';
      const change = (pointer, settings) => {
        settings[key] = clamp(layout[key] + pointer[coordinate] - event[coordinate], gridLimits[key]);
      };
      return this.layoutDrag(editor, layout, change, settings => groupSettings(root, settings),
        settings => this.applyGroup(editor.view, editor.note, images, settings));
    });
  }

  layoutDrag({view, note}, layout, change, render, apply) {
    const snapshot = view.state.doc;
    const draft = {...layout};
    return {
      preview: pointer => { change(pointer, draft); render(draft); },
      cancel: () => render(layout),
      apply: () => {
        if (Object.keys(draft).every(key => draft[key] === layout[key])) return;
        try {
          this.checkDocument(view, note, snapshot);
          apply(draft);
        } catch (error) {
          render(layout);
          new Notice(error.message);
        }
      },
    };
  }

  enableReorder(media, index, {view, note}, group) {
    media.draggable = true;
    media.addEventListener('dragstart', event => {
      if (event.target !== media || !event.dataTransfer) return;
      event.dataTransfer.setData('application/x-obsidian-image-text', String(index));
      event.dataTransfer.effectAllowed = 'move';
      group.drag = {index, snapshot: view.state.doc};
      group.root.classList.add('image-text-reordering');
    });
    media.addEventListener('dragend', () => {
      group.root.classList.remove('image-text-reordering');
      group.drag = null;
    });
    media.addEventListener('dragover', event => {
      if (!group.drag || group.drag.index === index) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      media.classList.add('image-text-drop');
    });
    media.addEventListener('dragleave', event => {
      if (!media.contains(event.relatedTarget)) media.classList.remove('image-text-drop');
    });
    media.addEventListener('drop', event => {
      const drag = group.drag;
      if (!drag) return;
      event.preventDefault();
      event.stopPropagation();
      media.classList.remove('image-text-drop');
      if (drag.index === index) return;
      try {
        this.checkDocument(view, note, drag.snapshot);
        const order = [...group.images];
        order.splice(index, 0, order.splice(drag.index, 1)[0]);
        this.applyGroup(view, note, group.images, group.layout, order);
      } catch (error) { new Notice(error.message); }
    });
  }

  handleImageMenu(view, note, image, group, event) {
    if (event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu().setUseNativeMenu(false);
    this.addImageMenu(menu, view, note, image, group);
    menu.showAtMouseEvent(event);
  }

  groupAt(view, image) {
    const line = view.state.doc.lineAt(image.from);
    const entries = imagesOnLine(view, line);
    const groups = imageGroupRuns(entries, (left, right) => !view.state.sliceDoc(left.to, right.from).trim());
    return groups.find(group => group.images.some(entry => entry.from === image.from));
  }

  addImageMenu(menu, view, note, image, group) {
    const snapshot = view.state.doc;
    const item = (title, icon, execute) => menu.addItem(entry => entry.setTitle(title).setIcon(icon).onClick(() => {
      try {
        this.checkDocument(view, note, snapshot);
        execute();
      } catch (error) { new Notice(error.message); }
    }));
    if (!group) item('设置图片排版', 'panel-top', () => this.editLayout(view, note, image));
    item('裁剪与旋转', 'crop', () => this.cropImage(view, note, image));
    item('编辑当前图片', 'code-xml', () => this.editLink(view, note, image));
    const neighbors = this.adjacentImages(view, note, image);
    if (!group && neighbors.length >= 2) {
      item('一键组合', 'layout-grid', () => this.applyGroup(view, note, neighbors, this.newGrid(neighbors.length)));
    }
    if (group) item('设置组合', 'layout-grid', () => this.openGroup(view, note, group.images, group.layout));
    const picked = this.pickedImages(view, note);
    if (picked.length >= 2) item('组合选中的图片', 'images', () => this.combineSelected(view, note));
    if (picked.length) item('清除多选', 'square', () => view.dispatch({effects: toggleImage.of(null)}));
    if (!group && unpackAlt(image.alt).layout) {
      item('恢复普通图片', 'image', () => this.editLayout(view, note, image, true));
    }
  }

  zoomImage(source, label, appearance) {
    const modal = new Modal(this.app);
    modal.setTitle(label || source.name);
    modal.modalEl.addClass('image-text-zoom');
    mediaFrame(modal.contentEl, source, label || source.name, appearance);
    modal.open();
  }

  editLink(view, note, image) {
    if (!view.state.field(editorLivePreviewField, false)) {
      view.dispatch({selection: {anchor: image.from, head: image.to}, scrollIntoView: true});
    } else {
      view.dispatch({
        effects: revealImage.of({from: image.from, to: image.to}),
        selection: {anchor: image.to - 1},
        scrollIntoView: true,
      });
      const nativeAction = [...view.contentDOM.querySelectorAll('.image-embed .edit-block-button')].find(button =>
        view.posAtDOM(button.closest('.image-embed')) === image.from);
      nativeAction?.click();
      if (!nativeAction && !view.contentDOM.querySelector('.image-text-source-link')) {
        this.editLinkInDialog(view, note, image);
        return;
      }
    }
    view.focus();
  }

  editLinkInDialog(view, note, image) {
    view.dispatch({effects: revealImage.of(null)});
    const snapshot = view.state.doc;
    const modal = new Modal(this.app);
    modal.setTitle('编辑图片链接');
    modal.modalEl.addClass('image-text-dialog');
    const input = modal.contentEl.createEl('textarea', {cls: 'image-text-link-input', attr: {'aria-label': '图片 Markdown 链接'}});
    input.value = snapshot.sliceString(image.from, image.to);
    dialogActions(modal, () => {
      this.checkDocument(view, note, snapshot);
      const markdown = input.value.trim();
      if (parseImage(markdown)?.length !== markdown.length) throw new Error('请输入一条有效的 Markdown 图片链接。');
      view.dispatch({changes: {from: image.from, to: image.to, insert: markdown}, userEvent: 'input'});
    });
    modal.open();
    input.focus();
    input.select();
  }

  cropImage(view, note, image) {
    const source = this.imageSource(note, image.target);
    if (!source) return;
    const snapshot = view.state.doc;
    const {layout, appearance} = unpackAlt(image.alt);
    new CropModal(this.app, source, appearance, settings => {
      this.checkDocument(view, note, snapshot);
      this.applyImage(view, note, image, layout, {appearance: settings});
    }).open();
  }

  applyImage(view, note, image, layout, options) {
    const changes = {from: image.from, to: image.to, insert: image.write(packAlt(image.alt, layout, options))};
    view.dispatch({changes, userEvent: 'input'});
  }

  legacyGrid(count) {
    return {...defaultGrid, mode: 'grid', columns: count, width: 100, equalHeight: true};
  }

  newGrid(count) {
    return {mode: 'grid', columns: Math.min(count, 3), width: 100, ...defaultGrid, ...this.lastGrid};
  }

  openGroup(view, note, images, layout) {
    const snapshot = view.state.doc;
    const sources = images.map(image => this.imageSource(note, image.target));
    if (sources.some(source => !source)) return;
    const apply = settings => {
      this.checkDocument(view, note, snapshot);
      this.applyGroup(view, note, images, settings);
    };
    const settings = layout?.mode === 'row'
      ? this.legacyGrid(Math.min(images.length, gridLimits.columns[1]))
      : layout || this.newGrid(images.length);
    new GroupModal(this, sources, images, settings, apply, layout && (() => apply(null))).open();
  }

  rememberGrid(layout) {
    this.lastGrid = {...layout};
    const data = {...this.data, lastGrid: this.lastGrid};
    this.settingsQueue = this.settingsQueue.catch(() => {}).then(() => this.saveData(data));
    this.settingsQueue.catch(error => {
      console.error(error);
      new Notice('无法保存默认组合设置。');
    });
  }

  applyGroup(view, note, images, layout, order = images) {
    const {doc} = view.state;
    const {from} = images[0];
    const {to} = images.at(-1);
    const connected = images.every((image, index) => !index || !doc.sliceString(images[index - 1].to, image.from).trim());
    const existing = imageGroupRuns(images, (left, right) => doc.lineAt(left.from).number === doc.lineAt(right.from).number
      && !doc.sliceString(left.to, right.from).trim()).some(run => run.images.length === images.length);
    const links = order.map(image => image.write(packAlt(image.alt, layout)));
    const changes = connected ? {
      from, to, insert: existing ? links.join(layout ? ' ' : '\n\n') : rowBlock(doc, from, to, links),
    } : [
      {from, to: images[0].to, insert: rowBlock(doc, from, images[0].to, links)},
      ...images.slice(1).map(image => ({from: image.from, to: image.to})),
    ];
    view.dispatch({changes, effects: toggleImage.of(null), userEvent: 'input'});
    if (layout?.mode === 'grid') this.rememberGrid(layout);
  }

  pickedImages(view, note) {
    const {state} = view;
    return [...state.field(selectedImages, false) || []].sort((a, b) => a - b)
      .map(from => imageAt(view, from)).filter(image => image && this.imageSource(note, image.target));
  }

  combineSelected(view, note) {
    const picked = this.pickedImages(view, note);
    if (picked.length >= 2) this.applyGroup(view, note, picked, this.newGrid(picked.length));
  }

  adjacentImages(view, note, image) {
    const {state} = view;
    const {doc} = state;
    const entries = imagesOnLine(view, doc.lineAt(image.from));
    const index = entries.findIndex(entry => entry.from === image.from);
    if (index < 0) return [];
    let start = index;
    let end = index + 1;
    const connected = (left, right) => !doc.sliceString(left.to, right.from).trim();
    while (start > 0 && connected(entries[start - 1], entries[start])) start--;
    while (end < entries.length && connected(entries[end - 1], entries[end])) end++;
    const adjacent = entries.slice(start, end);
    for (const direction of [-1, 1]) {
      for (let number = doc.lineAt(image.from).number + direction; number > 0 && number <= doc.lines; number += direction) {
        const edge = direction < 0 ? adjacent[0] : adjacent.at(-1);
        const line = doc.line(number);
        if (!line.text.trim()) continue;
        const candidates = imagesOnLine(view, line);
        if (direction < 0) candidates.reverse();
        let last = edge;
        for (const entry of candidates) {
          if (!(direction < 0 ? connected(entry, last) : connected(last, entry))) break;
          if (direction < 0) adjacent.unshift(entry);
          else adjacent.push(entry);
          last = entry;
        }
        if (last === edge) break;
      }
    }
    const available = adjacent.map(entry => this.imageSource(note, entry.target));
    const at = adjacent.findIndex(entry => entry.from === image.from);
    let left = at;
    let right = at + 1;
    while (left > 0 && available[left - 1]) left--;
    while (available[right]) right++;
    return adjacent.slice(left, right);
  }

  selectedRow(view, note, from, to) {
    if (from === to) {
      const image = imageAt(view, from);
      return image ? this.adjacentImages(view, note, image) : [];
    }
    const {state} = view;
    const images = imagesBetween(state, from, to).filter(image => image.to <= to);
    let end = from;
    for (const image of images) {
      if (state.sliceDoc(end, image.from).trim() || !this.imageSource(note, image.target)) return [];
      end = image.to;
    }
    return state.sliceDoc(end, to).trim() ? [] : images;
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
    const {layout} = unpackAlt(image.alt);
    const snapshot = view.state.doc;
    const apply = settings => {
      this.checkDocument(view, note, snapshot);
      this.applyImage(view, note, image, settings);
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
        this.composeInsertion(insertion, {...images[0], onClose: cleanup, attachment: true, getFile: () => getFile(0)});
        return;
      }
      const {view, snapshot, from} = insertion;
      new GroupModal(this, images, images.map(() => ({alt: ''})), this.newGrid(images.length), async layout => {
        this.checkDocument(view, note, snapshot);
        const links = [];
        for (let index = 0; index < files.length; index++) {
          const file = await getFile(index);
          this.checkDocument(view, note, snapshot);
          links.push(this.attachmentLink(file, files[index].name, layout));
        }
        const insert = rowBlock(snapshot, from, from, links);
        view.dispatch({changes: {from, insert}, selection: {anchor: from + insert.length}, userEvent: 'input'});
        this.rememberGrid(layout);
      }, null, cleanup).open();
    }, {once: true});
    input.hidden = true;
    input.addEventListener('cancel', () => input.remove(), {once: true});
    input.addEventListener('change', () => input.remove(), {once: true});
    input.ownerDocument.body.append(input);
    input.click();
  }

  pasteImages(event, editor, note) {
    const files = [...event.clipboardData?.files || []].filter(file => this.attachmentExtension(file));
    if (!files.length || event.defaultPrevented) return;
    const insertion = this.captureInsertion(editor, note);
    if (!insertion) return;
    event.preventDefault();
    const {view} = insertion;
    const pending = this.pendingPastes.get(view) || new Set();
    this.pendingPastes.set(view, pending);
    pending.add(insertion);
    this.finishPaste(files, insertion).catch(error => new Notice(error.message))
      .finally(() => pending.delete(insertion));
  }

  mapPastes(view, changes) {
    for (const paste of this.pendingPastes.get(view) || []) {
      if (paste.from !== paste.to && changes.touchesRange(paste.from, paste.to)) paste.cancelled = true;
      paste.from = changes.mapPos(paste.from, 1);
      paste.to = changes.mapPos(paste.to, 1);
    }
  }

  async finishPaste(files, insertion) {
    const {view, note} = insertion;
    const attachments = [];
    try {
      for (const file of files) attachments.push(await this.saveAttachment(file, note));
      if (insertion.cancelled || !view.dom.isConnected || view.state.field(editorInfoField, false)?.file !== note) {
        throw new Error('粘贴位置已变动，请重新粘贴图片。');
      }
      this.pendingPastes.get(view)?.delete(insertion);
      const {from, to} = insertion;
      const links = attachments.map(file => this.attachmentLink(file, pastedImageLabel));
      const insert = links.join(' ');
      const selection = view.state.selection.main;
      view.dispatch({
        changes: {from, to, insert},
        selection: selection.from === from && selection.to === to ? {anchor: from + insert.length} : undefined,
        userEvent: 'input.paste',
      });
    } catch (error) {
      await Promise.allSettled(attachments.map(file => this.app.vault.delete(file)));
      throw error;
    }
  }

  attachmentExtension(file) {
    const formats = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
      'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico'};
    return formats[file.type] || (imageExtensions.test(file.name) ? file.name.split('.').at(-1).toLowerCase() : '');
  }

  saveAttachment(file, note) {
    const save = this.attachmentQueue.then(async () => {
      const parent = note.parent?.path || '';
      const folder = normalizePath(parent + '/attachments');
      const {vault} = this.app;
      if (!vault.getAbstractFileByPath(folder)) {
        try { await vault.createFolder(folder); }
        catch (error) { if (!vault.getAbstractFileByPath(folder)) throw error; }
      }
      const entries = vault.getAbstractFileByPath(folder)?.children;
      if (!entries) throw new Error('attachments 路径已被同名文件占用。');
      const taken = new Set(entries.map(entry => /^image-(\d+)\.[^.]+$/i.exec(entry.name)?.[1]));
      let index = 1;
      while (taken.has(String(index))) index++;
      const path = folder + '/image-' + index + '.' + this.attachmentExtension(file);
      return vault.createBinary(path, await file.arrayBuffer());
    });
    this.attachmentQueue = save.catch(() => {});
    return save.catch(error => {
      console.error('图文混排：保存附件失败', error);
      throw new Error('无法保存图片附件，请检查 attachments 目录。');
    });
  }

  attachmentLink(file, label, layout) {
    const safeLabel = label.replace(/([\[\]\\])/g, '\\$1');
    return '![' + packAlt(safeLabel, layout) + '](attachments/' + file.name + ')';
  }

  imageLink(file, note, layout) {
    const parsed = parseImage('!' + this.app.fileManager.generateMarkdownLink(file, note.path));
    if (!parsed) throw new Error('无法生成图片链接。');
    return parsed.write(packAlt(parsed.alt, layout));
  }

  composeInsertion(insertion, {src, name, getFile, onClose, attachment}) {
    const {view, note, snapshot, from, to} = insertion;
    this.openLayout({
      src, name, onClose,
      nearbyText: this.nearbyText(snapshot, from),
      onApply: async layout => {
        this.checkDocument(view, note, snapshot);
        const file = await getFile();
        this.checkDocument(view, note, snapshot);
        const embed = attachment ? this.attachmentLink(file, name, layout) : this.imageLink(file, note, layout);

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
