import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  buildBookmarkletScript,
  buildWebBridgeExtensionFiles,
  type McpConnectionTarget,
  type WebBridgeExtensionFile,
} from '../../src/setup/mcp-client-installer.js';

const CANDIDATE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_ROOT = existsSync(path.join(CANDIDATE_ROOT, 'packages', 'mission-control', 'src'))
  ? CANDIDATE_ROOT
  : process.cwd();
const MISSION_CONTROL_SRC = path.join(REPO_ROOT, 'packages', 'mission-control', 'src');

const SAMPLE_TARGET_SPEC = {
  serverName: 'folderforge',
  mcpUrl: 'https://mcp.example.com/mcp',
  geminiMcpUrl: 'https://mcp.example.com/mcp/gemini',
  authMode: 'oauth' as const,
  builtinOAuth: {
    clientId: 'ff-web-ai',
    clientSecret: 'sec',
    authorizationUrl: 'https://mcp.example.com/oauth/authorize',
    tokenUrl: 'https://mcp.example.com/oauth/token',
    registrationUrl: 'https://mcp.example.com/oauth/register',
    discoveryUrl: 'https://mcp.example.com/.well-known/oauth-authorization-server',
    scopes: 'mcp:tools',
    approvalPin: '123456',
  },
};

const SAMPLE_TARGET: McpConnectionTarget = SAMPLE_TARGET_SPEC;

const STRING_OR_COMMENT_RE =
  /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

const HEX_COLOR_RE =
  /(?<![&\w])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;

const TRANSITION_ALL_RE = /\btransition-all\b/g;

function stripCommentsPreservingStrings(source: string): string {
  return source.replace(
    STRING_OR_COMMENT_RE,
    (_fullMatch: string, stringLiteral: string | undefined): string =>
      stringLiteral !== undefined ? stringLiteral : ' ',
  );
}

function readMissionControlFile(relativePath: string): string {
  const fullPath = path.join(MISSION_CONTROL_SRC, relativePath);
  expect(
    existsSync(fullPath),
    `Expected Mission Control source file to exist: ${relativePath}`,
  ).toBe(true);
  return readFileSync(fullPath, 'utf8');
}

function collectSourceFiles(dirPath: string, extensions: ReadonlySet<string>): string[] {
  const collected: string[] = [];
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectSourceFiles(fullPath, extensions));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (extensions.has(ext)) {
        collected.push(fullPath);
      }
    }
  }
  return collected.sort();
}

function extractExportedBlock(source: string, symbolName: string): string {
  const startPattern = new RegExp(`export\\s+(?:function|const)\\s+${symbolName}\\b`);
  const match = startPattern.exec(source);
  expect(match, `Expected exported symbol "${symbolName}"`).not.toBeNull();
  if (!match) {
    throw new Error(`Missing exported symbol: ${symbolName}`);
  }
  const startIndex = match.index;
  const headerLength = (match[0] ?? '').length;
  const rest = source.slice(startIndex + headerLength);
  const nextExportOffset = rest.search(/\nexport\s+(?:function|const|interface|type|class)\b/);
  return nextExportOffset === -1
    ? source.slice(startIndex)
    : source.slice(startIndex, startIndex + headerLength + nextExportOffset);
}

function requireExtensionFile(
  files: ReadonlyArray<WebBridgeExtensionFile>,
  targetPath: string,
): WebBridgeExtensionFile {
  const found = files.find((entry) => entry.path === targetPath);
  expect(found, `Expected extension file "${targetPath}" to be generated`).toBeDefined();
  if (!found) {
    throw new Error(`Missing generated extension file: ${targetPath}`);
  }
  return found;
}

describe('FolderForge Wave 7 — Airy Tactical Polish', () => {
  describe('1. Brand Palette Unification (src/setup/mcp-client-installer.ts)', () => {
    it('unifies popup.html and content.js onto Signal Emerald (#3be29a) and Tactical Obsidian (#0c1016 / #131a24) with zero legacy orange', () => {
      expect(SAMPLE_TARGET_SPEC.authMode).toBe('oauth');
      const extensionFiles = buildWebBridgeExtensionFiles(SAMPLE_TARGET);

      const popupFile = requireExtensionFile(extensionFiles, 'popup.html');
      const contentFile = requireExtensionFile(extensionFiles, 'content.js');

      const popupLower = popupFile.content.toLowerCase();
      const contentLower = contentFile.content.toLowerCase();

      // Signal Emerald accent + Tactical Obsidian surfaces in popup.html
      expect(popupLower).toContain('#3be29a');
      expect(popupLower).toContain('#0c1016');
      expect(popupLower).toContain('#131a24');
      expect(popupLower).not.toContain('#f97316');
      expect(popupLower).not.toContain('#fb923c');

      // Signal Emerald accent + Tactical Obsidian surfaces in content.js
      expect(contentLower).toContain('#3be29a');
      expect(contentLower).toContain('#0c1016');
      expect(contentLower).toContain('#131a24');
      expect(contentLower).not.toContain('#f97316');
      expect(contentLower).not.toContain('#fb923c');

      // Zero legacy orange across every generated Web Bridge file
      for (const file of extensionFiles) {
        const lower = file.content.toLowerCase();
        expect(lower, `Unexpected #f97316 in ${file.path}`).not.toContain('#f97316');
        expect(lower, `Unexpected #fb923c in ${file.path}`).not.toContain('#fb923c');
      }
    });

    it('unifies buildBookmarkletScript onto Signal Emerald (#3be29a) and Obsidian (#0c1016) with zero #f97316', () => {
      const bookmarklet = buildBookmarkletScript(SAMPLE_TARGET);
      expect(bookmarklet.startsWith('javascript:')).toBe(true);
      expect(bookmarklet).toContain('ff-web-ai');
      expect(bookmarklet).toContain('https://mcp.example.com/mcp/gemini');

      const bookmarkletLower = bookmarklet.toLowerCase();
      expect(bookmarkletLower).toContain('#3be29a');
      expect(bookmarkletLower).toContain('#0c1016');
      expect(bookmarkletLower).not.toContain('#f97316');
      expect(bookmarkletLower).not.toContain('#fb923c');
    });
  });

  describe('2. Source-Level Design System & Anti-Overlap Invariants (packages/mission-control/src/)', () => {
    it('ui.tsx anchors ToastProvider at bottom-3 / sm:bottom-5 (never top-4 right-4), caps stack via slice(-2) with dismiss aria-label, uses break-words on Code, and applies focus-visible:ring-2 on Input/Textarea/Select', () => {
      const uiSrc = readMissionControlFile('ui.tsx');

      const toastBlock = extractExportedBlock(uiSrc, 'ToastProvider');
      expect(toastBlock).toContain('bottom-3');
      expect(toastBlock).toContain('sm:bottom-5');
      expect(uiSrc).not.toContain('top-4 right-4');
      expect(toastBlock).not.toMatch(/\btop-4\b/);
      expect(toastBlock).toMatch(/<button[\s\S]*?aria-label=/);
      expect(toastBlock).toContain('slice(-2)');

      const codeBlock = extractExportedBlock(uiSrc, 'Code');
      expect(codeBlock).toContain('break-words');
      expect(codeBlock).not.toContain('break-all');

      const inputBlock = extractExportedBlock(uiSrc, 'Input');
      const textareaBlock = extractExportedBlock(uiSrc, 'Textarea');
      const selectBlock = extractExportedBlock(uiSrc, 'Select');
      expect(inputBlock).toContain('focus-visible:ring-2');
      expect(textareaBlock).toContain('focus-visible:ring-2');
      expect(selectBlock).toContain('focus-visible:ring-2');
    });

    it("i18n.tsx exports I18nProvider, useI18n, and LocaleSwitch, defaulting SSR (typeof window === 'undefined') to 'en' and browser sessions without saved preference to 'vi'", () => {
      const i18nSrc = readMissionControlFile('i18n.tsx');

      expect(i18nSrc).toMatch(/export\s+(?:function|const)\s+I18nProvider\b/);
      expect(i18nSrc).toMatch(/export\s+(?:function|const)\s+useI18n\b/);
      expect(i18nSrc).toMatch(/export\s+(?:function|const)\s+LocaleSwitch\b/);

      // SSR / Node unit-test determinism: typeof window === 'undefined' -> 'en'
      expect(i18nSrc).toMatch(
        /typeof\s+window\s*===\s*['"]undefined['"][\s\S]{0,160}?return\s+['"]en['"]/,
      );

      // Browser sessions without saved localStorage preference default to 'vi'
      expect(i18nSrc).toContain('localStorage');
      expect(i18nSrc).toMatch(/localStorage[\s\S]{0,360}?return\s+['"]vi['"]/);
    });

    it('App.tsx renders <I18nProvider> and <LocaleSwitch />', () => {
      const appSrc = readMissionControlFile('App.tsx');

      expect(appSrc).toMatch(/from\s+['"]\.\/i18n['"]/);
      expect(appSrc).toMatch(/<I18nProvider[\s>]/);
      expect(appSrc).toContain('</I18nProvider>');
      expect(appSrc).toMatch(/<LocaleSwitch[\s/>]/);
    });

    it('screens/Plugins.tsx does NOT contain the duplicate "+ + Gắn Custom MCP" string bug', () => {
      const pluginsSrc = readMissionControlFile(path.join('screens', 'Plugins.tsx'));

      expect(pluginsSrc).toContain('Gắn Custom MCP');
      expect(pluginsSrc).not.toContain('+ + Gắn Custom MCP');
      expect(pluginsSrc).not.toMatch(/<Plus[^>]*\/>\s*\+\s*Gắn Custom MCP/);
    });

    it('WebMcpConnectPanel.tsx hoists primary mode role="tablist" with the 1-Click Auto-Connect tab ("oneclick") above <OneClickMcpLauncher>', () => {
      const webMcpSrc = readMissionControlFile('WebMcpConnectPanel.tsx');

      expect(webMcpSrc).toMatch(/['"]oneclick['"]/);
      expect(webMcpSrc).toMatch(/id:\s*['"]oneclick['"]/);
      expect(webMcpSrc).toMatch(/['"]oauth['"]/);

      const tablistIndex = webMcpSrc.indexOf('role="tablist"');
      const launcherIndex = webMcpSrc.indexOf('<OneClickMcpLauncher');

      expect(tablistIndex).toBeGreaterThan(-1);
      expect(launcherIndex).toBeGreaterThan(-1);
      expect(
        tablistIndex,
        'Expected role="tablist" to appear before <OneClickMcpLauncher> so users reach OAuth 01->08 without scrolling past 750px',
      ).toBeLessThan(launcherIndex);
    });

    it('screens/Tunnels.tsx includes smart compact auto-collapse state when a named or connector tunnel is already running', () => {
      const tunnelsSrc = readMissionControlFile(path.join('screens', 'Tunnels.tsx'));

      const cfWizardIndex = tunnelsSrc.indexOf('<CloudflareQuickConnect');
      expect(cfWizardIndex).toBeGreaterThan(-1);

      const beforeCfWizard = tunnelsSrc.slice(0, cfWizardIndex);
      expect(beforeCfWizard).toMatch(/kind\s*===\s*['"]named['"]/);
      expect(beforeCfWizard).toContain('connector-token');
      expect(beforeCfWizard).toMatch(/state\s*===\s*['"]running['"]/);
      expect(beforeCfWizard).toMatch(/useState<\s*boolean/);
    });

    it('screens/Settings.tsx embeds OneClickMcpLauncher directly for 1-Click Auto-Connect', () => {
      const settingsSrc = readMissionControlFile(path.join('screens', 'Settings.tsx'));

      expect(settingsSrc).toMatch(
        /import\s*\{[^}]*\bOneClickMcpLauncher\b[^}]*\}\s*from\s*['"]\.\.\/OneClickMcpLauncher['"]/,
      );
      expect(settingsSrc).toContain('<OneClickMcpLauncher');
    });

    it('maintains zero hardcoded hex colors outside theme.css across packages/mission-control/src/**/*.tsx and zero transition-all across all .tsx/.css files', () => {
      const themeCss = readMissionControlFile('theme.css').toLowerCase();
      expect(themeCss).toContain('#3be29a');
      expect(themeCss).toContain('#0c1016');
      expect(themeCss).toContain('#131a24');
      expect(themeCss).not.toContain('#f97316');
      expect(themeCss).not.toContain('#fb923c');

      const tsxFiles = collectSourceFiles(MISSION_CONTROL_SRC, new Set(['.tsx']));
      expect(tsxFiles.length).toBeGreaterThanOrEqual(10);

      const hexViolations: Array<{ file: string; matches: string[] }> = [];
      for (const filePath of tsxFiles) {
        const stripped = stripCommentsPreservingStrings(readFileSync(filePath, 'utf8'));
        const matches = stripped.match(HEX_COLOR_RE);
        if (matches && matches.length > 0) {
          hexViolations.push({
            file: path.relative(MISSION_CONTROL_SRC, filePath).replace(/\\/g, '/'),
            matches: Array.from(new Set(matches)),
          });
        }
      }
      expect(hexViolations).toEqual([]);

      const cssFiles = collectSourceFiles(MISSION_CONTROL_SRC, new Set(['.css']));
      expect(cssFiles.length).toBeGreaterThanOrEqual(1);
      for (const cssPath of cssFiles) {
        if (path.basename(cssPath) === 'theme.css') {
          continue;
        }
        const strippedCss = stripCommentsPreservingStrings(readFileSync(cssPath, 'utf8'));
        const cssHexMatches = strippedCss.match(HEX_COLOR_RE) ?? [];
        expect(
          cssHexMatches,
          `Unexpected hardcoded hex color outside theme.css in ${path.relative(MISSION_CONTROL_SRC, cssPath)}`,
        ).toEqual([]);
      }

      const allComponentAndStyleFiles = collectSourceFiles(
        MISSION_CONTROL_SRC,
        new Set(['.tsx', '.css']),
      );
      const transitionAllViolations: Array<{ file: string; count: number }> = [];
      for (const filePath of allComponentAndStyleFiles) {
        const stripped = stripCommentsPreservingStrings(readFileSync(filePath, 'utf8'));
        const matches = stripped.match(TRANSITION_ALL_RE);
        if (matches && matches.length > 0) {
          transitionAllViolations.push({
            file: path.relative(MISSION_CONTROL_SRC, filePath).replace(/\\/g, '/'),
            count: matches.length,
          });
        }
      }
      expect(transitionAllViolations).toEqual([]);
    });
  });
});
