import { t } from "../i18n.js";

/**
 * Shared frame for toolbar dialogs: header (icon, title, subtitle, close), scrollable body
 * and a footer for actions. Static dialogs in index.html use the same class names.
 */
export interface DialogFrame {
  dialog: HTMLDialogElement;
  title: HTMLHeadingElement;
  subtitle: HTMLParagraphElement;
  body: HTMLDivElement;
  footer: HTMLDivElement;
}

const svgNs = "http://www.w3.org/2000/svg";
/** Builds a stroke icon without innerHTML; `d` comes from constants only. */
export function icon(d: string): SVGSVGElement {
  const svg = document.createElementNS(svgNs, "svg"); svg.setAttribute("class", "ui-icon"); svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
  const path = document.createElementNS(svgNs, "path"); path.setAttribute("d", d); svg.append(path);
  return svg;
}

export function createDialogFrame(options: { className: string; title: string; subtitle?: string; iconFrom?: string }): DialogFrame {
  const dialog = document.createElement("dialog");
  dialog.className = `app-dialog ${options.className}`;
  // Focus the dialog itself on open so the first control does not show a stray focus ring.
  dialog.autofocus = true; dialog.tabIndex = -1;
  const header = document.createElement("header"); header.className = "dialog-header";
  const iconBox = document.createElement("span"); iconBox.className = "dialog-header-icon"; iconBox.setAttribute("aria-hidden", "true");
  const source = options.iconFrom ? document.querySelector(`#${options.iconFrom} svg`) : null;
  if (source) iconBox.append(source.cloneNode(true));
  const copy = document.createElement("div"); copy.className = "dialog-header-copy";
  const title = document.createElement("h2"); title.className = "dialog-title"; title.textContent = options.title;
  title.id = `${options.className.split(" ")[0]}-title`; dialog.setAttribute("aria-labelledby", title.id);
  const subtitle = document.createElement("p"); subtitle.className = "dialog-subtitle"; subtitle.textContent = options.subtitle ?? "";
  copy.append(title, subtitle);
  const close = document.createElement("button"); close.type = "button"; close.className = "dialog-close";
  close.setAttribute("aria-label", t("Close", "关闭")); close.title = t("Close", "关闭"); close.append(icon("M6 6l12 12M18 6 6 18"));
  close.addEventListener("click", () => dialog.close());
  header.append(...(source ? [iconBox] : []), copy, close);
  const body = document.createElement("div"); body.className = "dialog-body";
  const footer = document.createElement("div"); footer.className = "dialog-footer";
  dialog.append(header, body, footer);
  return { dialog, title, subtitle, body, footer };
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(text: string, variant: "primary" | "secondary" | "danger" | "ghost" = "secondary"): HTMLButtonElement {
  const node = element("button", `${variant}-button`, text); node.type = "button"; return node;
}

/** A titled card inside a dialog body; `actions` render at the right of the section heading. */
export function section(title: string, ...actions: HTMLElement[]): { root: HTMLElement; content: HTMLDivElement } {
  const root = element("section", "dialog-section");
  const head = element("div", "dialog-section-head");
  head.append(element("h3", "dialog-section-title", title), ...actions);
  const content = element("div", "dialog-section-content");
  root.append(head, content);
  return { root, content };
}

export function emptyState(text: string): HTMLElement { return element("div", "dialog-empty", text); }

export function pill(text: string, tone: "ok" | "muted" | "warn" | "danger" = "muted"): HTMLElement { return element("span", `dialog-pill ${tone}`, text); }

export function checkbox(text: string): { label: HTMLLabelElement; input: HTMLInputElement } {
  const label = element("label", "dialog-check"), input = element("input"); input.type = "checkbox";
  label.append(input, element("span", undefined, text));
  return { label, input };
}

export function field(text: string, control: HTMLElement, wide = false): HTMLLabelElement {
  const label = element("label", wide ? "dialog-field wide" : "dialog-field");
  label.append(element("span", "dialog-field-label", text), control);
  return label;
}

/**
 * showModal() focuses the first focusable control, which paints a focus ring on the close button.
 * Move that initial focus to the dialog itself; keyboard users still reach the close button with Tab.
 */
export function installDialogFocus(): void {
  new MutationObserver(records => {
    for (const record of records) {
      const target = record.target as HTMLElement;
      if (!(target instanceof HTMLDialogElement) || !target.classList.contains("app-dialog") || !target.open) continue;
      if (document.activeElement?.classList.contains("dialog-close")) { target.tabIndex = -1; target.focus({ preventScroll: true }); }
    }
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
}
