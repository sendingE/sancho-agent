import { t } from "../i18n.js";
import { composerCommands, parseComposerCommand } from "../composer-command.js";

export interface ComposerSkillSuggestion {
  name: string;
  description: string;
}

interface MenuEntry {
  id: string;
  code: string;
  insertText: string;
  label: string;
  englishLabel: string;
  description: string;
  englishDescription: string;
}

const workspaceSkillSuggestions = new Map<string, ComposerSkillSuggestion[]>();
let fallbackSkillSuggestions: ComposerSkillSuggestion[] = [];
const skillListeners = new Set<() => void>();

export function setWorkspaceSkillCommands(workspace: string | undefined, skills: ComposerSkillSuggestion[]): void {
  const next = skills.map((item) => ({ name: item.name, description: item.description }));
  if (workspace) workspaceSkillSuggestions.set(workspace, next);
  fallbackSkillSuggestions = next;
  for (const listener of skillListeners) listener();
}

function skillsForWorkspace(workspace: string | undefined): ComposerSkillSuggestion[] {
  if (workspace && workspaceSkillSuggestions.has(workspace)) {
    return workspaceSkillSuggestions.get(workspace)!;
  }
  return fallbackSkillSuggestions;
}

function isReadySkillInvocation(text: string, skills: readonly ComposerSkillSuggestion[]): boolean {
  const match = /^\/skill(?:\s+|:)([^\s]+)(?:\s+[\s\S]*)?$/.exec(text.trim());
  if (!match) return false;
  const target = match[1]!;
  return skills.some((skill) => skill.name === target);
}

/** Inline completion keeps the command visible and waits for an explicit send. */
export class ComposerCommands {
  private readonly menu = document.createElement("div");
  private dismissedValue: string | undefined;
  private composing = false;
  private matches: MenuEntry[] = [];
  private matchesSignature = "";
  private selectedIndex = 0;
  private readonly changed = () => {
    this.dismissedValue = undefined;
    this.refresh();
  };
  private readonly focused = () => {
    this.dismissedValue = undefined;
    this.refresh();
  };
  private readonly blurred = () => this.hide();
  private readonly compositionStart = () => {
    this.composing = true;
    this.hide();
  };
  private readonly compositionEnd = () => {
    this.composing = false;
    this.changed();
  };
  private readonly keydown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (this.composing || event.isComposing || event.keyCode === 229)) {
      // Let the IME commit text, without reaching the later Enter-to-submit listener.
      event.stopImmediatePropagation();
      return;
    }
    if (
      event.isComposing ||
      this.composing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      this.menu.hidden
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.dismissedValue = this.prompt.value;
      this.hide();
      return;
    }
    const skills = skillsForWorkspace(this.getWorkspace?.());
    const readyToSubmit =
      Boolean(parseComposerCommand(this.prompt.value)) || isReadySkillInvocation(this.prompt.value, skills);
    if (event.key === "Tab" || (event.key === "Enter" && !readyToSubmit)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) this.choose(this.selectedIndex);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      if (this.matches.length > 1) {
        this.selectedIndex = (this.selectedIndex + 1) % this.matches.length;
        this.updateSelection();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (this.matches.length > 1) {
        this.selectedIndex = (this.selectedIndex - 1 + this.matches.length) % this.matches.length;
        this.updateSelection();
      }
    }
  };

  constructor(
    form: HTMLFormElement,
    private readonly prompt: HTMLTextAreaElement,
    paneId: string,
    private readonly getWorkspace?: () => string | undefined,
  ) {
    this.menu.id = `composer-commands-${paneId}`;
    this.menu.className = "composer-command-menu";
    this.menu.hidden = true;
    this.menu.setAttribute("role", "listbox");
    this.menu.setAttribute("aria-label", t("Session commands", "会话命令"));
    prompt.setAttribute("aria-controls", this.menu.id);
    prompt.setAttribute("aria-haspopup", "listbox");
    prompt.setAttribute("aria-expanded", "false");
    form.prepend(this.menu);
    prompt.addEventListener("input", this.changed);
    prompt.addEventListener("focus", this.focused);
    prompt.addEventListener("blur", this.blurred);
    prompt.addEventListener("click", this.changed);
    prompt.addEventListener("keyup", this.refresh);
    prompt.addEventListener("keydown", this.keydown);
    prompt.addEventListener("compositionstart", this.compositionStart);
    prompt.addEventListener("compositionend", this.compositionEnd);
    skillListeners.add(this.refresh);
  }

  readonly refresh = (): void => {
    const value = this.prompt.value;
    const matches = this.computeMatches(value);
    if (
      !matches.length ||
      this.composing ||
      document.activeElement !== this.prompt ||
      this.prompt.disabled ||
      this.dismissedValue === value ||
      this.prompt.selectionStart !== value.length ||
      this.prompt.selectionEnd !== value.length
    ) {
      this.hide();
      return;
    }

    const signature = JSON.stringify(matches.map((item) => [item.id, item.description]));
    if (signature !== this.matchesSignature) {
      this.matchesSignature = signature;
      this.matches = matches;
      this.selectedIndex = 0;
      this.menu.replaceChildren();
      matches.forEach((entry, index) => {
        const option = document.createElement("button");
        option.type = "button";
        option.tabIndex = -1;
        option.id = `${this.menu.id}-${entry.id}`;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(index === this.selectedIndex));
        const name = document.createElement("code");
        const label = document.createElement("strong");
        const description = document.createElement("span");
        const key = document.createElement("kbd");
        name.textContent = entry.code;
        label.textContent = t(entry.englishLabel, entry.label);
        description.textContent = t(entry.englishDescription, entry.description);
        key.textContent = "Tab";
        option.append(name, label, description, key);
        option.addEventListener("pointerdown", (event) => event.preventDefault());
        option.addEventListener("click", () => this.choose(index));
        this.menu.append(option);
      });
    } else {
      this.selectedIndex = Math.min(this.selectedIndex, matches.length - 1);
      this.updateSelection();
    }

    this.menu.hidden = false;
    this.prompt.setAttribute("aria-expanded", "true");
    const active = this.matches[this.selectedIndex];
    if (active) this.prompt.setAttribute("aria-activedescendant", `${this.menu.id}-${active.id}`);
  };

  private computeMatches(value: string): MenuEntry[] {
    const skills = skillsForWorkspace(this.getWorkspace?.());
    const singleToken = /^\/([^\s/]*)$/.exec(value)?.[1];
    if (singleToken !== undefined) {
      const lower = singleToken.toLowerCase();
      const builtins: MenuEntry[] = composerCommands
        .filter(
          (command) =>
            [command.name, ...command.aliases].some((name) => name.startsWith(singleToken)) ||
            command.label.startsWith(singleToken),
        )
        .map((command) => ({
          id: command.name,
          code: `/${command.name}`,
          insertText: `/${command.name} `,
          label: command.label,
          englishLabel: command.englishLabel,
          description: command.description,
          englishDescription: command.englishDescription,
        }));
      const skillEntries: MenuEntry[] = skills
        .filter((skill) => "skill".startsWith(lower) || skill.name.toLowerCase().startsWith(lower))
        .map((skill) => ({
          id: `skill-${skill.name}`,
          code: `/skill ${skill.name}`,
          insertText: `/skill ${skill.name} `,
          label: `技能 · ${skill.name}`,
          englishLabel: `Skill · ${skill.name}`,
          description: skill.description,
          englishDescription: skill.description,
        }));
      return [...builtins, ...skillEntries];
    }

    const skillArg = /^\/skill(?:\s+|:)([^\s]*)$/.exec(value)?.[1];
    if (skillArg !== undefined) {
      const lower = skillArg.toLowerCase();
      return skills
        .filter((skill) => skill.name.toLowerCase().startsWith(lower))
        .map((skill) => ({
          id: `skill-${skill.name}`,
          code: `/skill ${skill.name}`,
          insertText: `/skill ${skill.name} `,
          label: `技能 · ${skill.name}`,
          englishLabel: `Skill · ${skill.name}`,
          description: skill.description,
          englishDescription: skill.description,
        }));
    }

    return [];
  }

  private updateSelection(): void {
    const buttons = this.menu.querySelectorAll<HTMLButtonElement>("[role=option]");
    buttons.forEach((button, idx) => {
      const selected = idx === this.selectedIndex;
      button.setAttribute("aria-selected", String(selected));
      button.classList.toggle("selected", selected);
      if (selected) button.scrollIntoView({ block: "nearest" });
    });
    const active = this.matches[this.selectedIndex];
    if (active) this.prompt.setAttribute("aria-activedescendant", `${this.menu.id}-${active.id}`);
  }

  private choose(index: number): void {
    const entry = this.matches[index];
    if (!entry) return;
    this.prompt.value = entry.insertText;
    this.prompt.focus();
    this.prompt.setSelectionRange(this.prompt.value.length, this.prompt.value.length);
    this.prompt.dispatchEvent(new Event("input", { bubbles: true }));
    this.hide();
  }

  private hide(): void {
    this.menu.hidden = true;
    this.matchesSignature = "";
    this.prompt.setAttribute("aria-expanded", "false");
    this.prompt.removeAttribute("aria-activedescendant");
  }

  dispose(): void {
    skillListeners.delete(this.refresh);
    this.prompt.removeEventListener("input", this.changed);
    this.prompt.removeEventListener("focus", this.focused);
    this.prompt.removeEventListener("blur", this.blurred);
    this.prompt.removeEventListener("click", this.changed);
    this.prompt.removeEventListener("keyup", this.refresh);
    this.prompt.removeEventListener("keydown", this.keydown);
    this.prompt.removeEventListener("compositionstart", this.compositionStart);
    this.prompt.removeEventListener("compositionend", this.compositionEnd);
    this.menu.remove();
  }
}
