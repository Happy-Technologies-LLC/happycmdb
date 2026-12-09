// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import type { RootOptions } from 'react-dom/client';
import { logClientError } from './logger';

/**
 * React 19 root error handlers (HAP-1280). React's defaults print the raw error, which can quote server data or
 * tokens. These log only the sanitized error class; the error and React's errorInfo are never read.
 */
export const rootErrorOptions = {
  onCaughtError: (error: unknown): void => {
    logClientError('React render error caught by an error boundary', error);
  },
  onUncaughtError: (error: unknown): void => {
    logClientError('React render error not caught by an error boundary', error);
  },
} satisfies RootOptions;
