// The Workspace editor's two colour themes, built from the app's design tokens
// (app/src/renderer/src/styles/tokens.css) on top of VS Code's Light+ and Dark+ token
// colours, which Theia ships. The values are copied, not read at run time: the editor is a
// separate web origin and cannot load the app's stylesheet.

interface Palette {
  canvas: string;
  panel: string;
  hover: string;
  active: string;
  line: string;
  lineStrong: string;
  controlLine: string;
  fg: string;
  fgMuted: string;
  fgSubtle: string;
  accent: string;
  accentHover: string;
  accentFg: string;
  accentSubtle: string;
  accentText: string;
  focus: string;
  info: string;
  success: string;
  warning: string;
  danger: string;
  selection: string;
  syntax: { keyword: string; string: string; number: string; comment: string; type: string; fn: string; property: string; special: string; definition: string; operator: string };
}

const light: Palette = {
  canvas: '#ffffff',
  panel: '#f7f7f8',
  hover: '#f0f0f2',
  active: '#e7e7ea',
  line: '#e4e4e7',
  lineStrong: '#d4d4d8',
  controlLine: '#8a8a94',
  fg: '#18181b',
  fgMuted: '#52525b',
  fgSubtle: '#66666f',
  accent: '#4f46e5',
  accentHover: '#4338ca',
  accentFg: '#ffffff',
  accentSubtle: '#eef0ff',
  accentText: '#4338ca',
  focus: '#4f46e5',
  info: '#1d4ed8',
  success: '#127436',
  warning: '#a14a06',
  danger: '#b91c1c',
  selection: '#e4e4fd',
  syntax: { keyword: '#6d28d9', string: '#137538', number: '#a14a06', comment: '#5f5f68', type: '#1d4ed8', fn: '#0b6a84', property: '#52525b', special: '#be185d', definition: '#18181b', operator: '#52525b' },
};

const dark: Palette = {
  canvas: '#16161a',
  panel: '#1b1b20',
  hover: '#24242a',
  active: '#2e2e35',
  line: '#2b2b32',
  lineStrong: '#3b3b44',
  controlLine: '#6c6c78',
  fg: '#ececf1',
  fgMuted: '#b0b0ba',
  fgSubtle: '#9595a0',
  accent: '#5b5bd6',
  accentHover: '#4c4cc4',
  accentFg: '#ffffff',
  accentSubtle: '#25254a',
  accentText: '#a8a9ff',
  focus: '#8b8cf8',
  info: '#7cb2ff',
  success: '#5fd68a',
  warning: '#f2b84b',
  danger: '#ff8a8a',
  selection: '#292946',
  syntax: { keyword: '#c4a7ff', string: '#7ee0a0', number: '#f2b84b', comment: '#9a9aa5', type: '#7cb2ff', fn: '#67d4e8', property: '#b0b0ba', special: '#f9a8d4', definition: '#ececf1', operator: '#b0b0ba' },
};

function colors(p: Palette): Record<string, string> {
  return {
    foreground: p.fg,
    descriptionForeground: p.fgMuted,
    errorForeground: p.danger,
    focusBorder: p.focus,
    'widget.border': p.line,
    'widget.shadow': '#00000014',
    'selection.background': p.selection,
    'textLink.foreground': p.accentText,
    'textLink.activeForeground': p.accentText,
    'icon.foreground': p.fgMuted,

    'editor.background': p.canvas,
    'editor.foreground': p.fg,
    'editor.lineHighlightBackground': p.panel,
    'editor.lineHighlightBorder': p.panel,
    'editor.selectionBackground': p.selection,
    'editor.inactiveSelectionBackground': p.active,
    'editorLineNumber.foreground': p.fgSubtle,
    'editorLineNumber.activeForeground': p.fg,
    'editorCursor.foreground': p.accent,
    'editorIndentGuide.background1': p.line,
    'editorIndentGuide.activeBackground1': p.lineStrong,
    'editorWhitespace.foreground': p.lineStrong,
    'editorWidget.background': p.panel,
    'editorWidget.border': p.line,
    'editorGroup.border': p.line,
    'editorGroupHeader.tabsBackground': p.panel,
    'editorGroupHeader.tabsBorder': p.line,
    'editorError.foreground': p.danger,
    'editorWarning.foreground': p.warning,
    'editorInfo.foreground': p.info,
    'editorGutter.addedBackground': p.success,
    'editorGutter.modifiedBackground': p.info,
    'editorGutter.deletedBackground': p.danger,

    'tab.activeBackground': p.canvas,
    'tab.activeForeground': p.fg,
    'tab.inactiveBackground': p.panel,
    'tab.inactiveForeground': p.fgMuted,
    'tab.border': p.line,
    'tab.activeBorderTop': p.accent,
    'tab.hoverBackground': p.hover,

    'activityBar.background': p.panel,
    'activityBar.foreground': p.fg,
    'activityBar.inactiveForeground': p.fgSubtle,
    'activityBar.border': p.line,
    'activityBar.activeBorder': p.accent,
    'activityBarBadge.background': p.accent,
    'activityBarBadge.foreground': p.accentFg,

    'sideBar.background': p.panel,
    'sideBar.foreground': p.fg,
    'sideBar.border': p.line,
    'sideBarTitle.foreground': p.fgMuted,
    'sideBarSectionHeader.background': p.panel,
    'sideBarSectionHeader.foreground': p.fg,
    'sideBarSectionHeader.border': p.line,

    'list.hoverBackground': p.hover,
    'list.activeSelectionBackground': p.active,
    'list.activeSelectionForeground': p.fg,
    'list.inactiveSelectionBackground': p.active,
    'list.inactiveSelectionForeground': p.fg,
    'list.focusOutline': p.focus,
    'list.highlightForeground': p.accentText,

    'panel.background': p.canvas,
    'panel.border': p.line,
    'panelTitle.activeForeground': p.fg,
    'panelTitle.inactiveForeground': p.fgMuted,
    'panelTitle.activeBorder': p.accent,

    'statusBar.background': p.panel,
    'statusBar.foreground': p.fgMuted,
    'statusBar.border': p.line,
    'statusBar.noFolderBackground': p.panel,
    'statusBar.noFolderForeground': p.fgMuted,
    'statusBarItem.hoverBackground': p.hover,

    'button.background': p.accent,
    'button.foreground': p.accentFg,
    'button.hoverBackground': p.accentHover,
    'button.secondaryBackground': p.active,
    'button.secondaryForeground': p.fg,
    'button.secondaryHoverBackground': p.hover,

    'input.background': p.canvas,
    'input.foreground': p.fg,
    'input.border': p.controlLine,
    'input.placeholderForeground': p.fgSubtle,
    'inputOption.activeBorder': p.accent,
    'dropdown.background': p.canvas,
    'dropdown.border': p.controlLine,
    'checkbox.border': p.controlLine,
    'badge.background': p.accentSubtle,
    'badge.foreground': p.accentText,
    'progressBar.background': p.accent,
    'scrollbarSlider.background': `${p.lineStrong}99`,
    'scrollbarSlider.hoverBackground': p.lineStrong,
    'scrollbarSlider.activeBackground': p.controlLine,

    'titleBar.activeBackground': p.panel,
    'titleBar.activeForeground': p.fg,
    'titleBar.inactiveBackground': p.panel,
    'titleBar.inactiveForeground': p.fgMuted,
    'titleBar.border': p.line,
    'menubar.selectionBackground': p.hover,
    'menubar.selectionForeground': p.fg,
    'menu.background': p.canvas,
    'menu.foreground': p.fg,
    'menu.selectionBackground': p.active,
    'menu.selectionForeground': p.fg,
    'menu.border': p.line,
    'quickInput.background': p.canvas,
    'quickInputList.focusBackground': p.active,
    'quickInputList.focusForeground': p.fg,
    'notifications.background': p.canvas,
    'notifications.border': p.line,

    'terminal.background': p.canvas,
    'terminal.foreground': p.fg,
    'terminalCursor.foreground': p.accent,
    'terminal.selectionBackground': p.selection,
  };
}

function tokenColors(p: Palette): Array<{ scope: string | string[]; settings: { foreground?: string; fontStyle?: string } }> {
  return [
    { scope: ['comment.line.double-slash.ael', 'comment.line.number-sign.ael', 'comment.block.ael'], settings: { foreground: p.syntax.comment, fontStyle: 'italic' } },
    { scope: ['keyword.control.ael', 'keyword.other.declaration.ael', 'keyword.other.use.ael', 'keyword.other.block.ael'], settings: { foreground: p.syntax.keyword } },
    { scope: ['keyword.operator.logical.ael', 'keyword.operator.ael'], settings: { foreground: p.syntax.operator } },
    { scope: ['string.quoted.double.ael', 'string.quoted.triple.ael'], settings: { foreground: p.syntax.string } },
    { scope: ['constant.character.escape.ael', 'punctuation.definition.template-expression.begin.ael', 'punctuation.definition.template-expression.end.ael'], settings: { foreground: p.syntax.special } },
    { scope: ['constant.numeric.ael', 'constant.numeric.duration.ael', 'constant.language.ael'], settings: { foreground: p.syntax.number } },
    { scope: 'entity.name.type.ael', settings: { foreground: p.syntax.type } },
    { scope: ['entity.name.function.ael', 'support.function.capability.ael'], settings: { foreground: p.syntax.fn } },
    { scope: 'variable.other.property.ael', settings: { foreground: p.syntax.property } },
  ];
}

export interface AelThemeDefinition {
  id: 'ael-light' | 'ael-dark';
  label: string;
  uiTheme: 'vs' | 'vs-dark';
  base: 'light' | 'dark';
  json: { name: string; include: string; colors: Record<string, string>; tokenColors: ReturnType<typeof tokenColors> };
}

export const AEL_THEMES: readonly AelThemeDefinition[] = [
  {
    id: 'ael-light',
    label: 'AEL Light',
    uiTheme: 'vs',
    base: 'light',
    json: { name: 'AEL Light', include: './light_plus.json', colors: colors(light), tokenColors: tokenColors(light) },
  },
  {
    id: 'ael-dark',
    label: 'AEL Dark',
    uiTheme: 'vs-dark',
    base: 'dark',
    json: { name: 'AEL Dark', include: './dark_plus.json', colors: colors(dark), tokenColors: tokenColors(dark) },
  },
];
