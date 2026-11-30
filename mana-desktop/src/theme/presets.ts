export interface ThemePreset {
  id: string;
  label: string;
  isLight: boolean;
  isGlass: boolean;
  background: string;
  panel: string;
  panel2: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  userBubble: string;
  manaBubble: string;
  codeText: string;
  green: string;
  warn: string;
}

// Ported verbatim from windows-native-launcher/DarkTheme.cs (#576, #652, #688)
export const THEME_PRESETS: Record<string, ThemePreset> = {
  mana: {
    id: "mana",
    label: "Mana",
    isLight: true,
    isGlass: true,
    background: "#f5f3fa",
    panel: "#ffffff",
    panel2: "#eee7f8",
    border: "#d9d0ec",
    text: "#1b1e3f",
    muted: "#67628a",
    accent: "#6a5fb8",
    userBubble: "#e7defa",
    manaBubble: "#e3f1fd",
    codeText: "#4f4596",
    green: "#23874a",
    warn: "#a86b0c",
  },
  manaNight: {
    id: "manaNight",
    label: "Mana night",
    isLight: false,
    isGlass: true,
    background: "#181624",
    panel: "#221f33",
    panel2: "#2a2640",
    border: "#3a3556",
    text: "#ece9f8",
    muted: "#a39fc0",
    accent: "#a99ef0",
    userBubble: "#3b3460",
    manaBubble: "#22304a",
    codeText: "#c9bdfb",
    green: "#3fb96a",
    warn: "#d99a2b",
  },
  violet: {
    id: "violet",
    label: "Violet",
    isLight: false,
    isGlass: false,
    background: "#1c1a18",
    panel: "#242220",
    panel2: "#2c2a27",
    border: "#3a3733",
    text: "#e8e4de",
    muted: "#948d84",
    accent: "#9d8ce0",
    userBubble: "#3a3560",
    manaBubble: "#2a2725",
    codeText: "#e0b975",
    green: "#3fb96a",
    warn: "#d99a2b",
  },
  neutral: {
    id: "neutral",
    label: "Neutral dark",
    isLight: false,
    isGlass: false,
    background: "#18191b",
    panel: "#202225",
    panel2: "#2a2d31",
    border: "#383c41",
    text: "#e8e9eb",
    muted: "#9a9ea5",
    accent: "#4fb3a8",
    userBubble: "#283838",
    manaBubble: "#212427",
    codeText: "#e0b975",
    green: "#3fb96a",
    warn: "#d99a2b",
  },
  light: {
    id: "light",
    label: "Light",
    isLight: true,
    isGlass: false,
    background: "#f5f5f7",
    panel: "#ffffff",
    panel2: "#eceef3",
    border: "#d9dce3",
    text: "#1c1c24",
    muted: "#6a6e78",
    accent: "#7a5fe0",
    userBubble: "#e4e1fb",
    manaBubble: "#eef0f5",
    codeText: "#5b48c2",
    green: "#23874a",
    warn: "#a86b0c",
  },
  highContrast: {
    id: "highContrast",
    label: "High contrast",
    isLight: false,
    isGlass: false,
    background: "#000000",
    panel: "#000000",
    panel2: "#111111",
    border: "#ffffff",
    text: "#ffffff",
    muted: "#dcdcdc",
    accent: "#ffff00",
    userBubble: "#262626",
    manaBubble: "#000000",
    codeText: "#ffff00",
    green: "#3fb96a",
    warn: "#ffff00",
  },
};

export function applyThemePreset(presetId: string, accentHex?: string | null): ThemePreset {
  const preset = THEME_PRESETS[presetId] ?? THEME_PRESETS.mana;
  const accent = accentHex && /^#[0-9a-fA-F]{6}$/.test(accentHex.trim()) ? accentHex.trim() : preset.accent;

  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.style.setProperty("--mana-bg", preset.background);
    root.style.setProperty("--mana-panel", preset.panel);
    root.style.setProperty("--mana-panel2", preset.panel2);
    root.style.setProperty("--mana-border", preset.border);
    root.style.setProperty("--mana-text", preset.text);
    root.style.setProperty("--mana-muted", preset.muted);
    root.style.setProperty("--mana-accent", accent);
    root.style.setProperty("--mana-user-bubble", preset.userBubble);
    root.style.setProperty("--mana-bubble", preset.manaBubble);
    root.style.setProperty("--mana-code-text", preset.codeText);
    root.style.setProperty("--mana-green", preset.green);
    root.style.setProperty("--mana-warn", preset.warn);
    root.dataset.theme = preset.id;
    root.dataset.glass = preset.isGlass ? "true" : "false";
  }

  return { ...preset, accent };
}
