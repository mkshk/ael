import { describe, expect, it } from 'vitest';
import {
  browserUserAgent,
  isEditorUrl,
  isExternalLink,
  isLocalUrl,
  isPreviewRequest,
  partitionFor,
  previewAddress,
  previewPartition,
  workspaceFragment,
} from '../../../src/main/workspace/urls';

describe('the editor’s addresses', () => {
  it('admits only the editor and its webview hosts, on its port', () => {
    for (const url of ['http://localhost:4100/', 'ws://localhost:4100/socket.io/?x', 'http://0a1b-2c.webview.localhost:4100/webview/index.html'])
      expect(isEditorUrl(url, 4100), url).toBe(true);
    for (const url of [
      'http://localhost:4101/',
      'https://localhost:4100/',
      'http://127.0.0.1:4100/',
      'http://evil.localhost:4100/',
      'http://a.b.webview.localhost:4100/',
      'http://user:pw@localhost:4100/',
      'http://example.com/',
      'file:///etc/passwd',
      'not a url',
    ])
      expect(isEditorUrl(url, 4100), url).toBe(false);
  });

  it('hands http(s) links elsewhere to the system browser, never other schemes or the editor', () => {
    expect(isExternalLink('https://github.com/x', 4100)).toBe(true);
    expect(isExternalLink('http://localhost:5173/', 4100)).toBe(true);
    expect(isExternalLink('http://localhost:4100/', 4100)).toBe(false);
    expect(isExternalLink('file:///etc/passwd', 4100)).toBe(false);
    expect(isExternalLink('javascript:alert(1)', 4100)).toBe(false);
    expect(isExternalLink(`https://x.com/${'a'.repeat(9000)}`, 4100)).toBe(false);
  });

  it('names the folder in the URL fragment as Theia reads it', () => {
    expect(workspaceFragment('/home/u/my project', 'linux')).toBe('#/home/u/my%20project');
    expect(workspaceFragment('C:\\Users\\u\\proj', 'win32')).toBe('#/C:/Users/u/proj');
    expect(workspaceFragment('\\\\server\\share\\proj', 'win32')).toBe('#//server/share/proj');
  });

  it('drops Electron from the user agent, so Theia runs as its browser app', () => {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ael/0.1.0 Chrome/156.0.0.0 Electron/45.8.2 Safari/537.36';
    expect(browserUserAgent(ua)).toBe('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36');
  });

  it('gives each profile its own partition', () => {
    expect(partitionFor('default')).toBe('persist:workspace-default');
    expect(() => partitionFor('../x')).toThrow();
  });
});

describe('what a preview may show', () => {
  it('turns what the address bar gets into a local URL, or refuses it', () => {
    expect(previewAddress('5173')).toBe('http://localhost:5173/');
    expect(previewAddress(' localhost:3000/about?x=1 ')).toBe('http://localhost:3000/about?x=1');
    expect(previewAddress('127.0.0.1:8000')).toBe('http://127.0.0.1:8000/');
    expect(previewAddress('[::1]:8080')).toBe('http://[::1]:8080/');
    expect(previewAddress('https://app.localhost:8443/')).toBe('https://app.localhost:8443/');
    for (const bad of ['0', '70000', 'example.com', 'https://example.com', 'http://192.168.1.4:3000', 'file:///etc/passwd', 'javascript:alert(1)', 'http://user:pw@localhost:3000', 'localhost.example.com:3000', 'chrome://settings']) {
      expect(previewAddress(bad), bad).toBeNull();
    }
  });

  it('keeps top-level pages local; the page itself may load http(s) and WebSockets', () => {
    expect(isLocalUrl('http://localhost:5173/')).toBe(true);
    expect(isLocalUrl('https://example.com/')).toBe(false);
    expect(isPreviewRequest('https://fonts.example/a.woff2')).toBe(true);
    expect(isPreviewRequest('ws://localhost:5173/hmr')).toBe(true);
    expect(isPreviewRequest('file:///etc/passwd')).toBe(false);
    expect(isPreviewRequest('app://ael/index.html')).toBe(false);
  });

  it('gives previews their own partition per profile, apart from the editor', () => {
    expect(previewPartition('default')).toBe('persist:preview-default');
    expect(previewPartition('default')).not.toBe(partitionFor('default'));
    expect(() => previewPartition('a/b')).toThrow();
  });
});
