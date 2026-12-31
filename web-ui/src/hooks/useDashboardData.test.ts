// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useExportDashboard } from './useDashboardData';

const readBlob = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsText(blob);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useExportDashboard', () => {
  it('downloads the given data as a dated JSON file and releases the object URL', async () => {
    const blobs: Blob[] = [];
    window.URL.createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:export'; });
    window.URL.revokeObjectURL = vi.fn();
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    const { result } = renderHook(() => useExportDashboard());

    result.current.exportData('financial-management', { timeRange: '12m' });

    expect(downloads).toEqual([expect.stringMatching(/^financial-management-export-\d{4}-\d{2}-\d{2}\.json$/)]);
    expect(blobs).toHaveLength(1);
    expect(JSON.parse(await readBlob(blobs[0]))).toEqual({ timeRange: '12m' });
    expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:export');
  });
});
