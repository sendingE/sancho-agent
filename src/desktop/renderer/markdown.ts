import { t } from "../i18n.js";
import { Lexer, type Token } from "marked";
import { safeWebUrl } from "../web-link.js";

export interface MarkdownActions { copy(text: string): void; openLink?(url: string): void; image?(href: string, alt: string): HTMLElement }

/** Parse Markdown, then build an allowlisted DOM. Never insert model HTML. */
export function renderMarkdown(target: HTMLElement, text: string, actions: MarkdownActions): void {
  target.classList.add("markdown-body");
  if (text.length > 200_000) {
    target.replaceChildren();
    const pre = document.createElement("pre"); pre.className = "markdown-fallback"; pre.textContent = text;
    target.append(pre); return;
  }
  try { target.replaceChildren(renderTokens(Lexer.lex(text, { gfm: true }), actions)); }
  catch { target.replaceChildren(document.createTextNode(text)); }
}

function renderTokens(tokens: Token[], actions: MarkdownActions): DocumentFragment {
  const fragment = document.createDocumentFragment();
  for (const token of tokens) {
    const element = (tag: string, children: Token[] | undefined = "tokens" in token ? token.tokens : undefined): HTMLElement => {
      const node = document.createElement(tag);
      if (children) node.append(renderTokens(children, actions));
      else node.textContent = "text" in token ? token.text : token.raw;
      fragment.append(node); return node;
    };
    switch (token.type) {
      case "space": break;
      case "heading": element(`h${Math.min(6, Math.max(1, token.depth))}`); break;
      case "paragraph": element("p"); break;
      case "text":
        if (token.tokens) fragment.append(renderTokens(token.tokens, actions));
        else fragment.append(document.createTextNode(token.text));
        break;
      case "escape": case "html": fragment.append(document.createTextNode(token.text ?? token.raw)); break;
      case "strong": element("strong"); break;
      case "em": element("em"); break;
      case "del": element("del"); break;
      case "codespan": { const code = element("code", []); code.textContent = token.text; break; }
      case "br": fragment.append(document.createElement("br")); break;
      case "hr": fragment.append(document.createElement("hr")); break;
      case "blockquote": element("blockquote"); break;
      case "list": {
        const list = element(token.ordered ? "ol" : "ul", []);
        if (token.ordered && Number.isSafeInteger(token.start)) (list as HTMLOListElement).start = Number(token.start);
        for (const item of token.items) {
          const li = document.createElement("li");
          if (item.task) { const check = document.createElement("span"); check.className = "markdown-task"; check.textContent = item.checked ? "☑ " : "☐ "; li.append(check); }
          li.append(renderTokens(item.tokens, actions)); list.append(li);
        }
        break;
      }
      case "code": {
        const block = element("div", []); block.className = "markdown-code-block";
        const bar = document.createElement("div"); bar.className = "markdown-code-heading";
        const language = document.createElement("span"); language.textContent = (token.lang ?? "").split(/\s/)[0] || "code";
        const button = document.createElement("button"); button.type = "button"; button.textContent = t("Copy Code", "复制代码");
        button.addEventListener("click", () => actions.copy(token.text));
        const pre = document.createElement("pre"), code = document.createElement("code"); code.textContent = token.text;
        pre.append(code); bar.append(language, button); block.append(bar, pre); break;
      }
      case "link": {
        const url = safeWebUrl(token.href);
        if (!url) { fragment.append(renderTokens(token.tokens ?? [], actions)); break; }
        const link = element("a") as HTMLAnchorElement; link.href = url; link.title = url; link.rel = "noreferrer noopener";
        link.addEventListener("click", (event) => { event.preventDefault(); actions.openLink?.(url); }); break;
      }
      case "image": {
        if (actions.image) fragment.append(actions.image(token.href, token.text));
        else { const label = element("span", []); label.className = "markdown-image-placeholder"; label.textContent = t(`[Image: ${token.text || t("not loaded automatically", "未自动加载")}]`, `[图片：${token.text || t("not loaded automatically", "未自动加载")}]`); }
        break;
      }
      case "table": {
        const wrap = element("div", []); wrap.className = "markdown-table-scroll";
        const table = document.createElement("table"), head = document.createElement("thead"), body = document.createElement("tbody");
        for (const [index, cells] of [token.header, ...token.rows].entries()) {
          const row = document.createElement("tr");
          for (const [column, cell] of cells.entries()) {
            const td = document.createElement(index === 0 ? "th" : "td");
            const align = token.align[column]; if (["left", "center", "right"].includes(align)) td.className = `align-${align}`;
            td.append(renderTokens(cell.tokens, actions)); row.append(td);
          }
          (index === 0 ? head : body).append(row);
        }
        table.append(head, body); wrap.append(table); break;
      }
      default: fragment.append(document.createTextNode(token.raw ?? ""));
    }
  }
  return fragment;
}
