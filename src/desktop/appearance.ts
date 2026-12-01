import { join } from "node:path";
import { resolveSanchoHome } from "../auth/store.js";
import { atomicWrite, missing, readRegular } from "../storage/files.js";

export const appearancePreferences = ["system", "light", "dark", "nord", "tokyo-night", "mocha", "gruvbox"] as const;
export type AppearancePreference = (typeof appearancePreferences)[number];
export type EffectiveAppearance = Exclude<AppearancePreference, "system">;

export interface Appearance {
  preference: AppearancePreference;
  effective: EffectiveAppearance;
  dark: boolean;
}

export function isAppearancePreference(value: unknown): value is AppearancePreference {
  return appearancePreferences.some(preference => preference === value);
}

function resolveAppearance(preference: AppearancePreference, systemDark: boolean): Appearance {
  const effective = preference === "system" ? (systemDark ? "dark" : "light") : preference;
  return { preference, effective, dark: effective !== "light" };
}

export class AppearanceStore {
  readonly filePath: string;

  constructor(private readonly home = resolveSanchoHome()) {
    this.filePath = join(home, "ui", "appearance.json");
  }

  async read(): Promise<AppearancePreference> {
    try {
      const value: unknown = JSON.parse((await readRegular(this.home, this.filePath)).toString("utf8"));
      if (value && typeof value === "object" && "preference" in value && isAppearancePreference(value.preference)) {
        return value.preference;
      }
    } catch (error) {
      if (!missing(error) && !(error instanceof SyntaxError)) throw error;
    }
    return "system";
  }

  async write(preference: AppearancePreference): Promise<void> {
    if (!isAppearancePreference(preference)) throw new Error("Invalid appearance preference.");
    await atomicWrite(this.home, this.filePath, `${JSON.stringify({ preference })}\n`);
  }
}

interface NativeTheme {
  themeSource: "system" | "light" | "dark";
  readonly shouldUseDarkColors: boolean;
}

export class DesktopAppearance {
  private state = resolveAppearance("system", false);
  private tail: Promise<unknown> = Promise.resolve();
  private settingSource = false;

  constructor(
    private readonly store: Pick<AppearanceStore, "read" | "write">,
    private readonly nativeTheme: NativeTheme,
    private readonly changed: (appearance: Appearance) => void,
  ) {}

  get current(): Appearance {
    return { ...this.state };
  }

  async initialize(): Promise<void> {
    this.apply(await this.store.read());
  }

  set(preference: AppearancePreference): Promise<Appearance> {
    const next = this.tail.then(async () => {
      if (preference !== this.state.preference) {
        await this.store.write(preference);
        this.apply(preference);
      }
      return this.current;
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  systemUpdated(): void {
    if (!this.settingSource && this.state.preference === "system") {
      this.publish(resolveAppearance("system", this.nativeTheme.shouldUseDarkColors));
    }
  }

  private apply(preference: AppearancePreference): void {
    const source = preference === "system" || preference === "light" ? preference : "dark";
    if (this.nativeTheme.themeSource !== source) {
      this.settingSource = true;
      try { this.nativeTheme.themeSource = source; }
      finally { this.settingSource = false; }
    }
    this.publish(resolveAppearance(preference, this.nativeTheme.shouldUseDarkColors));
  }

  private publish(next: Appearance): void {
    if (next.preference === this.state.preference && next.effective === this.state.effective) return;
    this.state = next;
    this.changed(this.current);
  }
}
