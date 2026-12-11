/** Tiny DOM helpers. Text is always set with textContent, never parsed as HTML. */
import { createElement as createIconElement } from 'lucide';

type Child = Node | string | null | undefined | false;

export interface Props {
  class?: string;
  text?: string;
  attrs?: Record<string, string | boolean | undefined>;
  on?: { [K in keyof HTMLElementEventMap]?: (event: HTMLElementEventMap[K]) => void };
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (props.class) element.className = props.class;
  if (props.text !== undefined) element.textContent = props.text;
  for (const [name, value] of Object.entries(props.attrs ?? {})) {
    if (value === false || value === undefined) continue;
    element.setAttribute(name, value === true ? '' : value);
  }
  for (const [type, handler] of Object.entries(props.on ?? {})) {
    element.addEventListener(type, handler as EventListener);
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) element.append(child);
  }
  return element;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ----- icons, brand mark and theme --------------------------------------------------------

type IconNode = Parameters<typeof createIconElement>[0];

/** A lucide icon as an inline SVG (decorative: hidden from screen readers). */
export function icon(node: IconNode, size = 18): SVGElement {
  return createIconElement(node, { width: size, height: size, 'aria-hidden': 'true', 'stroke-width': 2 });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>, ...children: SVGElement[]): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

let brandIds = 0;

/** The app mark: gradient tile with a power glyph (same as the phone app and the icons). */
export function brandMark(size = 44): SVGSVGElement {
  const id = `brand${(brandIds += 1)}`;
  return svg(
    'svg',
    { class: 'brand-mark', width: String(size), height: String(size), viewBox: '0 0 64 64', 'aria-hidden': 'true' },
    svg(
      'defs',
      {},
      svg(
        'linearGradient',
        { id: `${id}-bg`, x1: '0', y1: '0', x2: '1', y2: '1' },
        svg('stop', { offset: '0', 'stop-color': '#2563eb' }),
        svg('stop', { offset: '0.55', 'stop-color': '#5a4bff' }),
        svg('stop', { offset: '1', 'stop-color': '#8b3dff' }),
      ),
      svg(
        'radialGradient',
        { id: `${id}-shine`, cx: '0.3', cy: '0.15', r: '0.9' },
        svg('stop', { offset: '0', 'stop-color': '#fff', 'stop-opacity': '0.35' }),
        svg('stop', { offset: '0.6', 'stop-color': '#fff', 'stop-opacity': '0' }),
      ),
    ),
    svg('rect', { width: '64', height: '64', rx: '18', fill: `url(#${id}-bg)` }),
    svg('rect', { width: '64', height: '64', rx: '18', fill: `url(#${id}-shine)` }),
    svg('path', {
      d: 'M32 15v15M21.4 21.6a15 15 0 1 0 21.2 0',
      fill: 'none',
      stroke: '#fff',
      'stroke-width': '5',
      'stroke-linecap': 'round',
    }),
  );
}

export type Theme = 'dark' | 'light';

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}
