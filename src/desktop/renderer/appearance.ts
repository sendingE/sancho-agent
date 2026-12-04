import type { Appearance, EffectiveAppearance } from "../appearance.js";

interface AppearanceBridge {
  desktopCommand(command: string, params?: unknown): Promise<unknown>;
  onNotification(listener: (message: { method: string; params?: unknown }) => void): () => void;
}

function isTheme(value: unknown): value is EffectiveAppearance {
  return value === "light" || value === "dark" || value === "nord" || value === "tokyo-night" || value === "mocha" || value === "gruvbox";
}

function state(value: unknown): Appearance | undefined {
  if (!value || typeof value !== "object") return;
  const { preference, effective, dark } = value as Partial<Appearance>;
  if (!isTheme(effective) || dark !== (effective !== "light")) return;
  if (preference === "system") {
    if (effective !== "light" && effective !== "dark") return;
  } else if (preference !== effective) return;
  return { preference, effective, dark };
}

export function watchAppearance(bridge: AppearanceBridge, onChange?: (appearance: Appearance) => void, root = document.documentElement): () => void {
  let applied: Appearance | undefined;
  let live = true;
  let receivedNotification = false;
  const apply = (appearance: Appearance) => {
    if (applied?.preference === appearance.preference && applied?.effective === appearance.effective) return;
    root.dataset.theme = appearance.effective;
    root.style.colorScheme = appearance.dark ? "dark" : "light";
    applied = appearance;
    onChange?.(appearance);
  };
  const params = new URLSearchParams(root.ownerDocument.defaultView?.location.search);
  const theme = params.get("theme");
  const early = state({ preference: params.get("appearance"), effective: theme, dark: theme !== "light" });
  if (early) apply(early);

  const unsubscribe = bridge.onNotification(message => {
    if (!live || message.method !== "desktop/appearance") return;
    const appearance = state(message.params);
    if (!appearance) return;
    receivedNotification = true;
    apply(appearance);
  });
  void bridge.desktopCommand("appearance_get").then(value => {
    if (!live || receivedNotification) return;
    const appearance = state(value);
    if (appearance) apply(appearance);
  }).catch(() => undefined);

  return () => { live = false; unsubscribe(); };
}
