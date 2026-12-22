import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildSmartSubdomainSuggestions,
  CustomDomainDnsNoticeCard,
} from '../../packages/mission-control/src/cloudflare-ui-helpers.js';

describe('cloudflare-ui-helpers: subdomain filtering & custom-domain DNS notice UX', () => {
  it('filters out unzipped archive boilerplate and hex fleet IDs while preserving clean project slugs', () => {
    expect(
      buildSmartSubdomainSuggestions('musashishao.tech', 'FolderForge-Full-Repo-Ready-To-Run'),
    ).toEqual(['mcp', 'ai', 'gemini', 'agent']);

    expect(buildSmartSubdomainSuggestions('musashishao.tech', 'flt_41a4feaa')).toEqual([
      'mcp',
      'ai',
      'gemini',
      'agent',
    ]);

    expect(
      buildSmartSubdomainSuggestions('musashishao.tech', 'Hotfix-Quickstart-Only'),
    ).toEqual(['mcp', 'ai', 'gemini', 'agent']);

    expect(buildSmartSubdomainSuggestions('musashishao.tech', 'crm-portal')).toEqual([
      'mcp',
      'crm-portal',
      'ai',
      'gemini',
      'agent',
    ]);
  });

  it('renders Edge-ready state with local Windows ISP DNS lag notice and 1-click Flush DNS CTA', () => {
    const html = renderToStaticMarkup(
      createElement(CustomDomainDnsNoticeCard, {
        baseUrl: 'https://mcp.musashishao.tech',
        hostname: 'mcp.musashishao.tech',
        port: 7411,
        statusCode: 200,
        latencyMs: 18,
        resolvedIp: '104.21.55.88',
        localDnsPending: true,
        reachable: true,
        messageVi: 'Tunnel cố định đã thông suốt trên Cloudflare Edge.',
        flushingDns: false,
        verifying: false,
        onFlushDnsAndVerify: () => undefined,
        onVerifyOnly: () => undefined,
      }),
    );

    expect(html).toContain('TÊN MIỀN CỐ ĐỊNH ĐÃ THÔNG SUỐT TRÊN INTERNET');
    expect(html).toContain('104.21.55.88');
    expect(html).toContain('Làm mới DNS máy tính');
    expect(html).toContain('ERR_NAME_NOT_RESOLVED');
  });

  it('renders non-destructive amber DNS syncing card when custom domain is still propagating', () => {
    const html = renderToStaticMarkup(
      createElement(CustomDomainDnsNoticeCard, {
        baseUrl: 'https://mcp.musashishao.tech',
        hostname: 'mcp.musashishao.tech',
        port: 7411,
        reachable: false,
        reason: 'DNS_NOT_REGISTERED',
        messageVi: 'Bản ghi DNS đang được đồng bộ lên Cloudflare.',
        flushingDns: false,
        verifying: false,
        onFlushDnsAndVerify: () => undefined,
        onVerifyOnly: () => undefined,
        onFallbackAutoTunnel: () => undefined,
      }),
    );

    expect(html).toContain('đang chờ đồng bộ DNS nhà mạng');
    expect(html).toContain('Làm mới DNS máy tính');
    expect(html).toContain('Tạm dùng Free Tunnel khác');
    expect(html).not.toContain('Tự động đổi sang cổng Tunnel khác hoạt động ngay');
  });
});
