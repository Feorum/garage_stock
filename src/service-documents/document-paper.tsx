import { File, Highlighter, Minus, Plus, Scan } from 'lucide-preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { hundredths } from '../pay-model';
import type { Context } from './drafts';
import { customerQuote } from './order';
import { billSummary } from './line-editor';
import { defaultNumber, DocumentIssue, initialDraft, type DocumentData } from './model';
import { orderPages } from './order-pages';
import { extraSpace, type Ink, type Page } from './paper-layout';
import { contractPages, invoicePages } from './word-pages';

function focusField(el: HTMLElement, field: string) {
  const panel = el.closest('.doc-editor');
  const input = panel?.querySelector<HTMLElement>('[data-doc-field="' + field + '"]');
  if (!input) return;
  const details = input.closest('details');
  if (details) details.open = true;
  input.focus({ preventScroll: true });
  input.scrollIntoView({ block: 'center', behavior: 'instant' });
}

function fieldOrigins({ draft, order, profile, workshop }: DocumentData, context: Context) {
  const originals = draft.kind === 'contract' ? [] : customerQuote(order, draft.kind, draft.includePlanned).lines;
  const defaults = initialDraft(order, draft.kind);
  return (field: string) => {
    const [group, key, column] = field.split('.');
    if (group === 'once') return 'once';
    if (group === 'customer') {
      const prop = key as keyof typeof profile;
      return profile[prop] === context.customer.profile[prop] ? 'customer' : 'manual';
    }
    if (group === 'workshop') {
      const prop = key as keyof typeof workshop;
      return workshop[prop] === context.workshop.details[prop] ? 'workshop' : 'manual';
    }
    if (group === 'works') {
      const row = draft.works[Number(key)], original = originals[Number(key)];
      if (!original || !row || row.name !== original.name) return 'manual';
      if (column === 'count' || column === 'price') {
        return hundredths(row[column]) === hundredths(original[column]) ? 'order' : 'manual';
      }
      return 'order';
    }
    if (key === 'date' || key === 'endDate') return draft[key] === defaults[key] ? 'auto' : 'manual';
    if (key === 'number' && draft.kind === 'contract' && draft.number === defaultNumber(draft.date)) return 'auto';
    if (key === 'brand' || key === 'model' || key === 'vin' || key === 'vehicle') {
      if (draft[key] && draft[key] === order[key]) return 'order';
    }
    return 'manual';
  };
}

function lineSpacing(line: Ink) {
  // WebKit can treat consecutive spaces as a single gap. Offset the following
  // glyphs explicitly so each space occupies its specified share of the line.
  const extra = extraSpace(line);
  if (!extra) return undefined;
  const letters = Array.from(line.text);
  return letters.map((_, i) => letters[i - 1] === ' ' ? extra.toFixed(4) : '0').join(' ');
}

function lettering({ text, weightChange }: Ink) {
  if (!weightChange) return text;
  const { at, weight } = weightChange;
  return [text.slice(0, at), <tspan font-weight={weight}>{text[at]}</tspan>, text.slice(at + 1)];
}

function PrintedPage({ sheet, index, width, origin, preview }: {
  sheet: Page; index: number; width: number; origin: ReturnType<typeof fieldOrigins>; preview: boolean;
}) {
  return <svg class="doc-page" viewBox={'0 0 ' + sheet.width + ' ' + sheet.height}
    width={width} height={width * sheet.height / sheet.width} role="group" aria-label={'Страница ' + (index + 1)}>
    <g stroke="black" stroke-linecap="square" fill="none">
      {sheet.rules.map((line, i) => <line key={i} x1={line.x} x2={line.endX} y1={line.y} y2={line.endY} stroke-width={line.weight}/>)}
    </g>
    {!preview && sheet.targets.map((target, i) => <rect key={i} x={target.x} y={target.y} width={target.width} height={target.height}
      fill="transparent" data-doc-jump={target.field} data-origin={target.label && origin(target.field)}
      role={target.label ? 'button' : undefined} aria-label={target.label} tabIndex={target.label ? 0 : undefined}/>)}
    {sheet.ink.map((line, i) => {
      const field = !preview && line.field || undefined;
      return <text key={i} x={line.x} y={line.y} font-size={line.size}
        font-weight={line.face === 'bold' ? 700 : 400} font-style={line.face === 'italic' ? 'italic' : 'normal'}
        fill={line.color ?? '#000'} pointer-events={!preview && !field ? 'none' : undefined} dx={lineSpacing(line)}
        role={field ? 'button' : undefined} tabIndex={field ? 0 : undefined} aria-label={field ? line.text : undefined}
        data-doc-jump={field} data-origin={field && origin(field)}>{lettering(line)}</text>;
    })}
  </svg>;
}

function layout(data: DocumentData) {
  const { draft, order } = data;
  try {
    if (draft.kind === 'contract') return { pages: contractPages(data) };
    const { bill, error } = billSummary(order, draft);
    const pages = draft.kind === 'invoice' ? invoicePages(data, bill) : orderPages(data, bill);
    return { pages, warning: error && 'Сумма неизвестна · ' + error };
  } catch (reason) {
    if (reason instanceof DocumentIssue) return { pages: [], warning: reason.message };
    throw reason;
  }
}

export function DocumentPaper({ data, context, preview, template = false }: {
  data: DocumentData; context: Context; preview: boolean; template?: boolean;
}) {
  const { pages, warning } = useMemo(() => layout(data),
    [data.draft, data.order, data.profile, data.workshop, data.once, data.template]);
  const origin = fieldOrigins(data, context);
  const viewport = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [height, setHeight] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(false);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const update = () => {
      setAvailable(node.clientWidth);
      setHeight(Number.parseFloat(getComputedStyle(node).maxHeight));
    };
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(node);
    update();
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      cancelAnimationFrame(frame);
    };
  }, []);
  const natural = (pages[0]?.width ?? 595.28) * 96 / 72;
  const fit = Math.max(.1, available / natural);
  const whole = Math.min(fit, Math.max(.1, height * 72 / 96 / (pages[0]?.height ?? 842)));
  const scale = zoom === 0 ? whole : zoom ?? fit;
  function scaleTo(value: number | null) {
    const node = viewport.current;
    if (!node) return;
    const ratio = (value === 0 ? whole : value ?? fit) / scale;
    const left = (node.scrollLeft + node.clientWidth / 2) * ratio - node.clientWidth / 2;
    const top = node.scrollTop * ratio;
    setZoom(value);
    requestAnimationFrame(() => { node.scrollLeft = value ? left : 0; node.scrollTop = top; });
  }
  return <article class="document-paper" aria-label={template ? 'Предпросмотр шаблона' :
    preview ? 'Предпросмотр документа' : 'Редактируемый документ'}>
    <div class="paper-tools">
      <span>{data.draft.kind === 'invoice' ? 'Letter' : 'A4'} · {pages.length} стр.</span>
      <div role="group" aria-label="Масштаб документа">
        <button type="button" onClick={() => scaleTo(0)} aria-pressed={zoom === 0}
          aria-label="Лист целиком" title="Лист целиком"><File size={16}/></button>
        <button type="button" onClick={() => scaleTo(null)} aria-pressed={zoom === null}
          aria-label="По ширине" title="По ширине"><Scan size={17}/></button>
        <button type="button" disabled={scale <= .25} onClick={() => scaleTo(Math.max(.25, scale - .25))}
          aria-label="Уменьшить"><Minus size={16}/></button>
        <button type="button" aria-label="Масштаб 100 %" title="Масштаб 100 %" onClick={() => scaleTo(1)}>{Math.round(scale * 100)}%</button>
        <button type="button" disabled={scale >= 3} onClick={() => scaleTo(Math.min(3, scale + .25))}
          aria-label="Увеличить"><Plus size={16}/></button>
      </div>
      {!preview && <button type="button" aria-pressed={highlight} onClick={() => setHighlight(!highlight)}
        aria-label="Подсветить поля" title="Подсветить поля"><Highlighter size={16}/></button>}
    </div>
    {!preview && highlight && <div class="doc-legend" aria-label="Источники полей">
      <span data-origin="workshop">Мастерская</span><span data-origin="customer">Клиент</span>
      {data.draft.kind !== 'contract' && <span data-origin="order">Заказ</span>}
      <span data-origin="manual">Вручную</span><span data-origin="auto">Автоматически</span>
    </div>}
    {warning && <p class="doc-caution" role="status">{warning}</p>}
    <div ref={viewport} class={'paper-scroll' + (highlight && !preview ? ' show-origins' : '')}
      tabIndex={0} role="region" aria-label="Листы документа" onKeyDown={e => {
        if (preview || !(e.target instanceof Element) || ![' ', 'Enter'].includes(e.key)) return;
        const field = e.target.closest('[data-doc-jump]')?.getAttribute('data-doc-jump');
        if (field) { e.preventDefault(); focusField(e.currentTarget, field); }
      }} onClick={e => {
        if (preview || !(e.target instanceof Element)) return;
        const field = e.target.closest('[data-doc-jump]')?.getAttribute('data-doc-jump');
        if (field) focusField(e.currentTarget, field);
      }}>
      {pages.map((sheet, i) => <PrintedPage key={i} sheet={sheet} index={i} origin={origin} preview={preview}
        width={zoom === null ? available : natural * scale}/>)}
    </div>
  </article>;
}
