import { describe, expect, it } from 'vitest';
import {
  detectHostCapabilities,
  type CapabilityExecResult,
  type CapabilityProbeDeps,
  type HostCapabilityEntry,
} from '../../src/doctor/capability-manifest.js';

const ALL_IDS: HostCapabilityEntry['id'][] = [
  'playwright',
  'chromium',
  'godot',
  'blender',
  'gimp',
  'inkscape',
  'ffmpeg',
  'libreoffice',
  'docker',
  'podman',
  'display',
  'xvfb',
  'gpu',
];

function byId(
  capabilities: HostCapabilityEntry[],
  id: HostCapabilityEntry['id']
): HostCapabilityEntry {
  const found = capabilities.find((entry) => entry.id === id);
  if (!found) throw new Error(`Missing capability entry: ${id}`);
  return found;
}

function minimalDeps(
  overrides: Partial<CapabilityProbeDeps> = {}
): Partial<CapabilityProbeDeps> {
  return {
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '22.12.0',
    now: Date.UTC(2026, 11, 19, 10, 0, 0),
    env: {},
    homedir: () => '/home/tester',
    existsSync: () => false,
    readdirSync: () => [],
    which: () => null,
    exec: (): CapabilityExecResult => ({
      ok: false,
      stdout: '',
      stderr: 'not found',
      status: 127,
    }),
    resolvePackageVersion: () => null,
    ...overrides,
  };
}

describe('detectHostCapabilities', () => {
  it('detects all 13 capabilities on a fully provisioned Linux host', () => {
    const binaries: Record<string, string> = {
      chromium: '/usr/bin/chromium',
      godot: '/usr/bin/godot',
      blender: '/usr/bin/blender',
      gimp: '/usr/bin/gimp',
      inkscape: '/usr/bin/inkscape',
      ffmpeg: '/usr/bin/ffmpeg',
      soffice: '/usr/bin/soffice',
      docker: '/usr/bin/docker',
      podman: '/usr/bin/podman',
      'xvfb-run': '/usr/bin/xvfb-run',
      'nvidia-smi': '/usr/bin/nvidia-smi',
    };

    const manifest = detectHostCapabilities(
      minimalDeps({
        env: { DISPLAY: ':0' },
        which: (bin) => binaries[bin] ?? null,
        resolvePackageVersion: (pkg) =>
          pkg === '@playwright/mcp'
            ? { version: '0.0.41', path: '/app/node_modules/@playwright/mcp/package.json' }
            : null,
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/chromium') return { ok: true, stdout: 'Chromium 131.0.6778.85', stderr: '', status: 0 };
          if (cmd === '/usr/bin/godot') return { ok: true, stdout: '4.3.stable.official', stderr: '', status: 0 };
          if (cmd === '/usr/bin/blender') return { ok: true, stdout: 'Blender 4.2.1 LTS', stderr: '', status: 0 };
          if (cmd === '/usr/bin/gimp') return { ok: true, stdout: 'GNU Image Manipulation Program version 2.10.38', stderr: '', status: 0 };
          if (cmd === '/usr/bin/inkscape') return { ok: true, stdout: 'Inkscape 1.3.2 (091e20ef0f, 2023-11-25)', stderr: '', status: 0 };
          if (cmd === '/usr/bin/ffmpeg') return { ok: true, stdout: 'ffmpeg version 6.1.1 Copyright (c) 2000-2023', stderr: '', status: 0 };
          if (cmd === '/usr/bin/soffice') return { ok: true, stdout: 'LibreOffice 24.2.7.2', stderr: '', status: 0 };
          if (cmd === '/usr/bin/docker' && args[0] === '--version') {
            return { ok: true, stdout: 'Docker version 27.3.1, build ce12230', stderr: '', status: 0 };
          }
          if (cmd === '/usr/bin/docker' && args[0] === 'info') {
            return { ok: true, stdout: '27.3.1', stderr: '', status: 0 };
          }
          if (cmd === '/usr/bin/podman') return { ok: true, stdout: 'podman version 5.2.2', stderr: '', status: 0 };
          if (cmd === '/usr/bin/nvidia-smi') return { ok: true, stdout: 'NVIDIA RTX 4090', stderr: '', status: 0 };
          return { ok: false, stdout: '', stderr: '', status: 1 };
        },
      })
    );

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.detectedAt).toBe('2026-12-19T10:00:00.000Z');
    expect(manifest.platform).toBe('linux');
    expect(manifest.arch).toBe('x64');
    expect(manifest.nodeVersion).toBe('22.12.0');
    expect(manifest.capabilities.map((c) => c.id)).toEqual(ALL_IDS);
    expect(manifest.summary).toEqual({
      total: 13,
      available: 13,
      degraded: 0,
      missing: 0,
      sensesReady: ALL_IDS,
    });

    expect(byId(manifest.capabilities, 'playwright')).toMatchObject({
      status: 'available',
      available: true,
      version: '0.0.41',
      category: 'browser',
    });
    expect(byId(manifest.capabilities, 'blender').version).toBe('4.2.1');
    expect(byId(manifest.capabilities, 'ffmpeg').version).toBe('6.1.1');
    expect(byId(manifest.capabilities, 'docker')).toMatchObject({
      status: 'available',
      available: true,
      version: '27.3.1',
    });
    expect(byId(manifest.capabilities, 'gpu')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'NVIDIA RTX 4090',
    });
  });

  it('reports all 13 capabilities as missing on a minimal headless Linux host', () => {
    const manifest = detectHostCapabilities(minimalDeps());

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.summary).toEqual({
      total: 13,
      available: 0,
      degraded: 0,
      missing: 13,
      sensesReady: [],
    });
    for (const entry of manifest.capabilities) {
      expect(entry.status).toBe('missing');
      expect(entry.available).toBe(false);
    }
  });

  it('marks Docker as degraded when CLI is installed but daemon is unreachable', () => {
    const manifest = detectHostCapabilities(
      minimalDeps({
        which: (bin) => (bin === 'docker' ? '/usr/bin/docker' : null),
        exec: (cmd, args) => {
          if (cmd === '/usr/bin/docker' && args[0] === '--version') {
            return { ok: true, stdout: 'Docker version 27.1.0, build 6312585', stderr: '', status: 0 };
          }
          if (cmd === '/usr/bin/docker' && args[0] === 'info') {
            return {
              ok: false,
              stdout: '',
              stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock',
              status: 1,
            };
          }
          return { ok: false, stdout: '', stderr: '', status: 1 };
        },
      })
    );

    const docker = byId(manifest.capabilities, 'docker');
    expect(docker).toMatchObject({
      status: 'degraded',
      available: false,
      path: '/usr/bin/docker',
      version: '27.1.0',
    });
    expect(docker.detail).toContain('daemon is not reachable');
    expect(manifest.summary.degraded).toBe(1);
    expect(manifest.summary.available).toBe(0);
    expect(manifest.summary.missing).toBe(12);
    expect(manifest.summary.sensesReady).not.toContain('docker');
  });

  it('handles Linux headless with Xvfb and DRM GPU render node', () => {
    const manifest = detectHostCapabilities(
      minimalDeps({
        platform: 'linux',
        env: {},
        which: (bin) => (bin === 'xvfb-run' ? '/usr/bin/xvfb-run' : null),
        existsSync: (p) => p === '/dev/dri/renderD128',
      })
    );

    expect(byId(manifest.capabilities, 'display')).toMatchObject({
      status: 'missing',
      available: false,
    });
    expect(byId(manifest.capabilities, 'xvfb')).toMatchObject({
      status: 'available',
      available: true,
      path: '/usr/bin/xvfb-run',
    });
    expect(byId(manifest.capabilities, 'gpu')).toMatchObject({
      status: 'available',
      available: true,
      path: '/dev/dri/renderD128',
    });
    expect(manifest.summary.sensesReady).toEqual(['xvfb', 'gpu']);
  });

  it('detects Wayland display on Linux', () => {
    const manifest = detectHostCapabilities(
      minimalDeps({
        platform: 'linux',
        env: { WAYLAND_DISPLAY: 'wayland-0' },
      })
    );

    expect(byId(manifest.capabilities, 'display')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'Wayland (wayland-0)',
    });
  });

  it('detects native desktop display and GPU on macOS and marks Xvfb as not needed', () => {
    const manifest = detectHostCapabilities(
      minimalDeps({
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        exec: (cmd, args) => {
          if (cmd === 'system_profiler' && args[0] === 'SPDisplaysDataType') {
            return {
              ok: true,
              stdout: 'Graphics/Displays:\n    Apple M3 Max:\n      Chipset Model: Apple M3 Max\n',
              stderr: '',
              status: 0,
            };
          }
          return { ok: false, stdout: '', stderr: '', status: 1 };
        },
      })
    );

    expect(byId(manifest.capabilities, 'display')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'Native macOS desktop display',
    });
    expect(byId(manifest.capabilities, 'xvfb')).toMatchObject({
      status: 'missing',
      available: false,
      detail: 'Not needed on native desktop OS',
    });
    expect(byId(manifest.capabilities, 'gpu')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'Apple M3 Max',
    });
  });

  it('detects native desktop display on Windows and treats SSH without DISPLAY as headless', () => {
    const desktop = detectHostCapabilities(
      minimalDeps({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
        existsSync: (p) => p.includes('ms-playwright'),
        readdirSync: () => ['chromium-1148'],
      })
    );

    expect(byId(desktop.capabilities, 'display')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'Native Windows desktop display',
    });
    expect(byId(desktop.capabilities, 'xvfb')).toMatchObject({
      status: 'missing',
      available: false,
      detail: 'Not needed on native desktop OS',
    });
    expect(byId(desktop.capabilities, 'chromium')).toMatchObject({
      status: 'available',
      available: true,
      detail: 'Found in Playwright browser cache',
    });

    const sshHeadless = detectHostCapabilities(
      minimalDeps({
        platform: 'win32',
        env: { SSH_CONNECTION: '10.0.0.1 54321 10.0.0.2 22' },
      })
    );
    expect(byId(sshHeadless.capabilities, 'display')).toMatchObject({
      status: 'missing',
      available: false,
    });
  });

  it('respects explicit env overrides for Chromium, Godot, and Blender', () => {
    const manifest = detectHostCapabilities(
      minimalDeps({
        env: {
          PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: '/opt/chrome/chrome',
          GODOT_BIN: '/opt/godot/godot4',
          BLENDER_BIN: '/opt/blender/blender',
        },
        existsSync: (p) =>
          p === '/opt/chrome/chrome' ||
          p === '/opt/godot/godot4' ||
          p === '/opt/blender/blender',
      })
    );

    expect(byId(manifest.capabilities, 'chromium')).toMatchObject({
      status: 'available',
      available: true,
      path: '/opt/chrome/chrome',
    });
    expect(byId(manifest.capabilities, 'godot')).toMatchObject({
      status: 'available',
      available: true,
      path: '/opt/godot/godot4',
    });
    expect(byId(manifest.capabilities, 'blender')).toMatchObject({
      status: 'available',
      available: true,
      path: '/opt/blender/blender',
    });
  });

  it('never throws even when all probe dependencies throw errors', () => {
    const manifest = detectHostCapabilities({
      platform: 'linux',
      arch: 'x64',
      nodeVersion: '22.12.0',
      env: {},
      homedir: () => {
        throw new Error('homedir boom');
      },
      existsSync: () => {
        throw new Error('exists boom');
      },
      readdirSync: () => {
        throw new Error('readdir boom');
      },
      which: () => {
        throw new Error('which boom');
      },
      exec: () => {
        throw new Error('exec timeout boom');
      },
      resolvePackageVersion: () => {
        throw new Error('resolve boom');
      },
    });

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.summary.total).toBe(13);
    expect(manifest.summary.missing).toBe(13);
  });

  it('auto-detects standard Windows and macOS GUI apps without Docker or PATH edits', () => {
    const winManifest = detectHostCapabilities(
      minimalDeps({
        platform: 'win32',
        env: { ProgramFiles: 'C:\\Program Files' },
        existsSync: (p) =>
          p === 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' ||
          p === 'C:\\Program Files\\LibreOffice\\program\\soffice.exe' ||
          p === 'C:\\Program Files\\Blender Foundation' ||
          p === 'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe',
        readdirSync: (p) =>
          p === 'C:\\Program Files\\Blender Foundation' ? ['Blender 4.2'] : [],
        exec: (cmd) => {
          if (cmd.toLowerCase().includes('powershell')) {
            return { ok: true, stdout: 'AMD Radeon RX 7800 XT', stderr: '', status: 0 };
          }
          return { ok: false, stdout: '', stderr: '', status: 1 };
        },
      })
    );

    expect(byId(winManifest.capabilities, 'chromium').available).toBe(true);
    expect(byId(winManifest.capabilities, 'libreoffice').path).toBe(
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe'
    );
    expect(byId(winManifest.capabilities, 'blender').path).toBe(
      'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe'
    );
    expect(byId(winManifest.capabilities, 'gpu').detail).toBe('AMD Radeon RX 7800 XT');
    expect(byId(winManifest.capabilities, 'docker').available).toBe(false);

    const macManifest = detectHostCapabilities(
      minimalDeps({
        platform: 'darwin',
        env: {},
        existsSync: (p) =>
          p === '/Applications/Blender.app/Contents/MacOS/Blender' ||
          p === '/opt/homebrew/bin/ffmpeg',
      })
    );
    expect(byId(macManifest.capabilities, 'blender').path).toBe(
      '/Applications/Blender.app/Contents/MacOS/Blender'
    );
    expect(byId(macManifest.capabilities, 'ffmpeg').path).toBe('/opt/homebrew/bin/ffmpeg');
  });
});
